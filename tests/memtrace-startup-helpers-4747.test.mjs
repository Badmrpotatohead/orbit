import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import {
  buildMemtraceAdoptionState,
  evaluateMemtraceRecoveryBudget,
  classifyMemtraceStartupDecision,
  classifyMemtraceImmediateExitFailure,
  classifyMemtraceLivenessState,
  classifyMemtracePortAvailability,
  decideMemtraceRecordedOwnerAction,
  decideMemtracePortOwnership,
  evaluateMemtracePortOwnerCleanup,
  isExpectedMemtraceProcess,
  isTransientSivantsVaultHttpFailure,
  MEMTRACE_PHANTOM_PORT_MESSAGE,
  MEMTRACE_PORT_CONFLICT_MESSAGE,
  selectMemtracePhantomPortSweepPids,
  shouldBypassMemtraceIdleGateForEnabledAutoStart,
  shouldBypassMemtraceIdleGateForCrashRecovery,
  shouldScheduleMemtraceAutoStartRetry,
} from '../src/memtrace-startup-helpers.js';
import { isPidAlive } from '../src/pid-utils.js';

test('decideMemtracePortOwnership: spawn when the port is free', () => {
  assert.deepEqual(decideMemtracePortOwnership({ portOwnerPid: null }), { action: 'spawn', reason: 'port-free' });
  assert.deepEqual(decideMemtracePortOwnership({ portOwnerPid: 0 }), { action: 'spawn', reason: 'port-free' });
});

test('decideMemtracePortOwnership: adopt Orbit\'s own daemon, even mid-index (tracked child)', () => {
  // healthy or busy, if it's our tracked child + a real memtrace process → adopt
  assert.deepEqual(
    decideMemtracePortOwnership({ portOwnerPid: 4242, portOwnerAlive: true, portOwnerIsExpected: true, trackedChildPid: 4242 }),
    { action: 'adopt', reason: 'own-daemon' },
  );
});

test('decideMemtracePortOwnership: adopt own daemon recorded in shared state across an Orbit restart', () => {
  // no tracked child this session (fresh Orbit process), but shared state says we spawned pid 5000
  assert.deepEqual(
    decideMemtracePortOwnership({ portOwnerPid: 5000, portOwnerAlive: true, portOwnerIsExpected: true, sharedStateOwnedBySpawn: true, sharedStatePid: 5000, trackedChildPid: null }),
    { action: 'adopt', reason: 'own-daemon' },
  );
});

test('decideMemtracePortOwnership: live unrecorded Memtrace is adoptable-pending, never seized', () => {
  // An alive expected family daemon may be doing crash recovery without HTTP.
  assert.deepEqual(
    decideMemtracePortOwnership({ portOwnerPid: 7777, portOwnerAlive: true, portOwnerIsExpected: true, sharedStateOwnedBySpawn: false, sharedStatePid: null, trackedChildPid: 100 }),
    { action: 'adoptable-pending', reason: 'live-memtrace-pending' },
  );
  // shared state records a DIFFERENT own pid → the daemon on the port is still foreign
  assert.deepEqual(
    decideMemtracePortOwnership({ portOwnerPid: 7777, portOwnerAlive: true, portOwnerIsExpected: true, sharedStateOwnedBySpawn: true, sharedStatePid: 9999 }),
    { action: 'adoptable-pending', reason: 'live-memtrace-pending' },
  );
});

test('decideMemtracePortOwnership: SEIZE a stale/dead Memtrace lock', () => {
  // an expected-memtrace identity but the pid is gone → stale lock
  assert.deepEqual(
    decideMemtracePortOwnership({ portOwnerPid: 8888, portOwnerAlive: false, portOwnerIsExpected: true }),
    { action: 'seize', reason: 'stale-memtrace' },
  );
  // dead owner with no identifiable process (phantom lock) → seize
  assert.deepEqual(
    decideMemtracePortOwnership({ portOwnerPid: 8888, portOwnerAlive: false, portOwnerIsExpected: false }),
    { action: 'seize', reason: 'dead-owner' },
  );
});

test('decideMemtracePortOwnership: NEVER kill a live non-Memtrace process on the port', () => {
  assert.deepEqual(
    decideMemtracePortOwnership({ portOwnerPid: 1234, portOwnerAlive: true, portOwnerIsExpected: false }),
    { action: 'blocked', reason: 'non-memtrace-owner' },
  );
  // pid reuse: shared state says we owned 1234, but the live process there isn't memtrace → do not kill
  assert.deepEqual(
    decideMemtracePortOwnership({ portOwnerPid: 1234, portOwnerAlive: true, portOwnerIsExpected: false, sharedStateOwnedBySpawn: true, sharedStatePid: 1234 }),
    { action: 'blocked', reason: 'non-memtrace-owner' },
  );
});

test('classifyMemtraceLivenessState splits query-ready / warming / down', () => {
  // Healthy /api/health → full query-ready regardless of repo probe.
  assert.equal(classifyMemtraceLivenessState({ healthHealthy: true, repoProbeAlive: false }), 'query-ready');
  assert.equal(classifyMemtraceLivenessState({ healthHealthy: true, repoProbeAlive: true }), 'query-ready');
  // Health blocked/unhealthy but /api/repos answers → busy/indexing, NOT offline (the false-Offline fix).
  assert.equal(classifyMemtraceLivenessState({ healthHealthy: false, repoProbeAlive: true }), 'warming');
  // Neither answers → genuinely down.
  assert.equal(classifyMemtraceLivenessState({ healthHealthy: false, repoProbeAlive: false }), 'down');
  assert.equal(classifyMemtraceLivenessState({}), 'down');
});

test('recovery-aware budget keeps active silent daemon recovering at minute 45', () => {
  const recovery = evaluateMemtraceRecoveryBudget({
    startedAt: 0,
    lastActiveAt: 2_640_000,
    now: 2_700_000,
    pidAlive: true,
    previousFacts: { cpuSeconds: 120, rssBytes: 8_000 },
    facts: { cpuSeconds: 121, rssBytes: 8_000 },
  });
  assert.equal(recovery.state, 'recovering');
  assert.equal(recovery.active, true);
});

test('recovery-aware budget fails only dead or inactive daemons', () => {
  assert.equal(evaluateMemtraceRecoveryBudget({ startedAt: 0, now: 1, pidAlive: false }).reason, 'pid-dead');
  assert.equal(evaluateMemtraceRecoveryBudget({
    startedAt: 0,
    lastActiveAt: 0,
    now: 10 * 60 * 1000,
    pidAlive: true,
    previousFacts: { cpuSeconds: 1, rssBytes: 1 },
    facts: { cpuSeconds: 1, rssBytes: 1 },
  }).reason, 'inactive-too-long');
});

test('adoption records the live pid and preserves protection across supervision cycles', () => {
  const first = buildMemtraceAdoptionState({
    existingState: { pid: null, status: 'starting' },
    ownerPid: 4242,
    livenessState: 'warming',
    now: '2026-07-14T16:00:00.000Z',
  });
  assert.deepEqual(first, {
    pid: 4242,
    ownedBySpawn: false,
    status: 'healthy',
    seizeProtectionStartedAt: '2026-07-14T16:00:00.000Z',
  });

  const second = buildMemtraceAdoptionState({
    existingState: first,
    ownerPid: 4242,
    livenessState: 'warming',
    now: '2026-07-14T16:01:00.000Z',
  });
  assert.equal(second.pid, 4242);
  assert.equal(second.status, 'healthy');
  assert.equal(second.seizeProtectionStartedAt, first.seizeProtectionStartedAt);

  const replacement = buildMemtraceAdoptionState({
    existingState: second,
    ownerPid: 4343,
    livenessState: 'warming',
    now: '2026-07-14T16:02:00.000Z',
  });
  assert.equal(replacement.pid, 4343);
  assert.equal(replacement.seizeProtectionStartedAt, '2026-07-14T16:02:00.000Z');
});

test('recorded adopted daemon survives timed-out probes while its real pid is alive, then permits takeover after exit', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  assert.ok(child.pid > 0, 'fixture must provide a real process pid');
  assert.equal(isPidAlive(child.pid), true, 'fixture pid must be alive without mocking the pid check');

  const timedOutLiveness = classifyMemtraceLivenessState({ healthHealthy: false, repoProbeAlive: false });
  assert.equal(timedOutLiveness, 'down');
  assert.deepEqual(
    decideMemtraceRecordedOwnerAction({
      recordedOwnerPid: child.pid,
      portOwnerPid: child.pid,
      recordedOwnerAlive: isPidAlive(child.pid),
      recordedOwnerIsExpected: true,
      protectionStartedAt: new Date().toISOString(),
    }),
    { action: 'adopt', reason: 'recorded-owner-alive', withinGrace: true },
    'a timed-out probe cannot authorize killing an adopted, verified, live daemon',
  );

  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(isPidAlive(child.pid), false, 'fixture pid must be observed dead by the real pid check');
  assert.deepEqual(
    decideMemtraceRecordedOwnerAction({
      recordedOwnerPid: child.pid,
      portOwnerPid: child.pid,
      recordedOwnerAlive: isPidAlive(child.pid),
      recordedOwnerIsExpected: true,
    }),
    { action: 'seize', reason: 'recorded-owner-dead' },
    'a genuinely dead recorded pid still permits takeover',
  );
});

test('classifies boot-time vault self-HTTP refusal as transient until the route is ready', () => {
  assert.equal(isTransientSivantsVaultHttpFailure({
    serverState: 'online',
    vaultRouteReady: false,
    errorMessage: 'fetch failed: ECONNREFUSED',
  }), true);

  assert.equal(isTransientSivantsVaultHttpFailure({
    serverState: 'online',
    vaultRouteReady: true,
    errorMessage: 'fetch failed: ECONNREFUSED',
  }), false);

  assert.equal(isTransientSivantsVaultHttpFailure({
    serverState: 'online',
    vaultRouteReady: false,
    errorMessage: 'vault GET /vault/SIVANTS_API_KEY -> HTTP 404',
  }), true);

  assert.equal(isTransientSivantsVaultHttpFailure({
    serverState: 'online',
    vaultRouteReady: false,
    errorMessage: 'unexpected vault read failure shape',
  }), true);

  assert.equal(isTransientSivantsVaultHttpFailure({
    serverState: 'online',
    vaultRouteReady: true,
    errorMessage: 'vault GET /vault/SIVANTS_API_KEY -> HTTP 404',
  }), false);
});

test('keeps legacy transient matching when vault route readiness is unavailable', () => {
  assert.equal(isTransientSivantsVaultHttpFailure({
    serverState: 'online',
    errorMessage: 'vault GET /vault/SIVANTS_NODE_ID -> HTTP 404',
  }), true);

  assert.equal(isTransientSivantsVaultHttpFailure({
    serverState: 'online',
    errorMessage: 'credential missing',
  }), false);
});

test('enabled daemon supervision never exhausts after five failed attempts', () => {
  assert.equal(shouldScheduleMemtraceAutoStartRetry({
    enabled: true,
    healthyOrOwned: false,
    // Simulate a clock-advanced sixth pass after the former five-attempt limit.
    failureCount: 5,
    now: 6 * 60 * 1000,
  }), true);
  assert.equal(shouldScheduleMemtraceAutoStartRetry({ enabled: false }), false);
  assert.equal(shouldScheduleMemtraceAutoStartRetry({ enabled: true, updateInFlight: true }), false);
  assert.equal(shouldScheduleMemtraceAutoStartRetry({ enabled: true, stopInProgress: true }), false);
});

test('classifies live and busy Memtrace port owners without spawning or killing them', () => {
  assert.deepEqual(classifyMemtraceStartupDecision({
    probeState: 'busy',
    trackedPidAlive: true,
    ownerIsExpected: true,
  }), { action: 'started', reason: 'tracked-child-alive' });

  assert.deepEqual(classifyMemtraceStartupDecision({
    probeState: 'healthy',
    trackedPidAlive: true,
    ownerIsExpected: true,
  }), { action: 'started', reason: 'tracked-child-healthy' });

  assert.deepEqual(classifyMemtraceStartupDecision({
    probeState: 'free',
    trackedPidAlive: false,
    portIsFree: true,
  }), { action: 'needs-spawn', reason: 'port-free' });

  assert.deepEqual(classifyMemtraceStartupDecision({
    probeState: 'busy',
    ownerIsExpected: true,
    probeEscalationComplete: false,
  }), { action: 'busy', reason: 'expected-daemon-health-pending' });

  assert.deepEqual(classifyMemtraceStartupDecision({
    probeState: 'busy',
    ownerIsExpected: true,
    probeEscalationComplete: true,
  }), { action: 'needs-cleanup', reason: 'expected-daemon-unhealthy' });
});

test('bypasses the Memtrace idle gate only after a bounded post-crash wait', () => {
  assert.equal(shouldBypassMemtraceIdleGateForCrashRecovery({
    recoveryRequestedAt: 1_000,
    now: 301_000,
    maxWaitMs: 300_000,
  }), true);

  assert.equal(shouldBypassMemtraceIdleGateForCrashRecovery({
    recoveryRequestedAt: 1_000,
    now: 300_999,
    maxWaitMs: 300_000,
  }), false);
});

test('busy queue simulation starts enabled Memtrace at the ten-minute idle cap', () => {
  assert.equal(shouldBypassMemtraceIdleGateForEnabledAutoStart({
    idle: false,
    requestedAt: 1_000,
    now: 601_000,
    maxWaitMs: 600_000,
  }), true, 'an old enabled-autostart request must bypass a busy queue');

  assert.equal(shouldBypassMemtraceIdleGateForEnabledAutoStart({
    idle: false,
    requestedAt: null,
    now: 601_000,
    maxWaitMs: 600_000,
  }), false, 'a cleared enabled-autostart request must not bypass a busy queue');
});

test('fresh boot Memtrace auto-start never gets crash-recovery idle bypass', () => {
  assert.equal(shouldBypassMemtraceIdleGateForCrashRecovery({
    recoveryRequestedAt: null,
    now: 301_000,
    maxWaitMs: 300_000,
  }), false);

  assert.equal(shouldBypassMemtraceIdleGateForCrashRecovery({
    now: 301_000,
    maxWaitMs: 300_000,
  }), false);
});

test('matches only expected Memtrace process identities', () => {
  const expected = {
    command: 'C:\\Program Files\\Orbit\\resources\\memtrace\\node.exe',
    args: ['C:\\Program Files\\Orbit\\resources\\memtrace\\bin\\memtrace.js'],
    installDir: 'C:\\Users\\me\\AppData\\Roaming\\Orbit\\memtrace',
  };

  assert.equal(isExpectedMemtraceProcess({
    executablePath: 'C:\\Program Files\\Orbit\\resources\\memtrace\\node.exe',
    commandLine: '"C:\\Program Files\\Orbit\\resources\\memtrace\\node.exe" "C:\\Program Files\\Orbit\\resources\\memtrace\\bin\\memtrace.js" daemon',
  }, expected), true);

  assert.equal(isExpectedMemtraceProcess({
    executablePath: 'C:\\Users\\me\\AppData\\Roaming\\Orbit\\memtrace\\node_modules\\@memtrace\\win32-x64\\bin\\memcore-server.exe',
    commandLine: '"C:\\Users\\me\\AppData\\Roaming\\Orbit\\memtrace\\node_modules\\@memtrace\\win32-x64\\bin\\memcore-server.exe"',
  }, expected), true);

  assert.equal(isExpectedMemtraceProcess({
    executablePath: 'C:\\Windows\\System32\\node.exe',
    commandLine: '"C:\\Windows\\System32\\node.exe" C:\\tmp\\unrelated-server.js',
  }, expected), false);

  assert.equal(isExpectedMemtraceProcess({
    executablePath: 'C:\\Tools\\memtrace.exe',
    commandLine: '"C:\\Tools\\memtrace.exe" daemon',
  }, expected), false);
});

test('phantom port sweep selects only stray Memtrace executables from the expected path', () => {
  const expected = {
    command: 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\memtrace\\node_modules\\@memtrace\\win32-x64\\bin\\memtrace.exe',
    installDir: 'C:\\Users\\me\\AppData\\Roaming\\Orbit\\memtrace-tools',
  };
  const trackedPid = 4100;
  const processes = [
    { pid: trackedPid, executablePath: expected.command, commandLine: `"${expected.command}" daemon` },
    { pid: 4200, executablePath: expected.command, commandLine: `"${expected.command}" mcp` },
    { pid: 4300, executablePath: 'C:\\Tools\\memtrace.exe', commandLine: '"C:\\Tools\\memtrace.exe" daemon' },
    { pid: 4400, executablePath: 'C:\\Windows\\System32\\not-memtrace.exe', commandLine: '' },
  ];

  assert.deepEqual(selectMemtracePhantomPortSweepPids(processes, trackedPid, expected), [4200]);
});

test('phantom port sweep accepts Memtrace executables beneath the known install directory', () => {
  const expected = {
    command: 'C:\\Program Files\\Orbit\\Orbit.exe',
    installDir: 'C:\\Users\\me\\AppData\\Roaming\\Orbit\\memtrace-tools',
  };
  const processes = [
    { pid: 5100, executablePath: 'C:\\Users\\me\\AppData\\Roaming\\Orbit\\memtrace-tools\\bin\\memtrace.exe' },
    { pid: 5100, executablePath: 'C:\\Users\\me\\AppData\\Roaming\\Orbit\\memtrace-tools\\bin\\memtrace.exe' },
  ];

  assert.deepEqual(selectMemtracePhantomPortSweepPids(processes, null, expected), [5100]);
});

test('phantom port sweep (v2) selects orphaned Memtrace HELPER processes by path family', () => {
  const binDir = 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\memtrace\\node_modules\\@memtrace\\win32-x64\\bin';
  const expected = {
    command: `${binDir}\\memtrace.exe`,
    installDir: 'C:\\Users\\me\\AppData\\Roaming\\Orbit\\memtrace-tools',
  };
  const trackedPid = 4100;
  const deadDaemonPid = 47120;
  const processes = [
    // (c) Orbit's tracked live child memtrace.exe → excluded
    { pid: trackedPid, parentPid: 900, executablePath: `${binDir}\\memtrace.exe` },
    // (d) helper whose parent chain leads to the tracked child → excluded
    { pid: 4101, parentPid: trackedPid, executablePath: `${binDir}\\memcore-server.exe` },
    { pid: 4102, parentPid: 4101, executablePath: `${binDir}\\memcortex-daemon.exe` },
    // (a) stray memcore-server.exe under the memtrace bin dir → selected
    { pid: 5001, parentPid: deadDaemonPid, executablePath: `${binDir}\\memcore-server.exe` },
    // (b) stray memcortex-daemon.exe under the memtrace bin dir → selected
    { pid: 5002, parentPid: deadDaemonPid, executablePath: `${binDir}\\memcortex-daemon.exe` },
    // (e) unrelated process named memcore-server.exe OUTSIDE the bin dir → excluded
    { pid: 5003, parentPid: 1, executablePath: 'C:\\Tools\\memcore-server.exe' },
    // (f) conhost.exe child of the dead daemon pid → selected; unrelated conhost → excluded
    { pid: 6001, parentPid: deadDaemonPid, executablePath: 'C:\\Windows\\System32\\conhost.exe' },
    { pid: 6002, parentPid: 12345, executablePath: 'C:\\Windows\\System32\\conhost.exe' },
    // conhost child of a selected helper → selected
    { pid: 6003, parentPid: 5001, executablePath: 'C:\\Windows\\System32\\conhost.exe' },
  ];

  const selected = selectMemtracePhantomPortSweepPids(processes, trackedPid, expected, [deadDaemonPid]);
  assert.deepEqual([...selected].sort((a, b) => a - b), [5001, 5002, 6001, 6003]);
});

test('allows stale Memtrace cleanup only after all safety criteria pass', () => {
  const expected = {
    command: 'C:\\Orbit\\memtrace\\node.exe',
    args: ['C:\\Orbit\\memtrace\\bin\\memtrace.js'],
    installDir: 'C:\\Orbit\\memtrace',
  };
  const processInfo = {
    pid: 3030,
    executablePath: 'C:\\Orbit\\memtrace\\node.exe',
    commandLine: '"C:\\Orbit\\memtrace\\node.exe" "C:\\Orbit\\memtrace\\bin\\memtrace.js" daemon',
    creationDate: '20260707120000.000000-000',
  };

  assert.deepEqual(evaluateMemtracePortOwnerCleanup({
    ownerPid: 3030,
    trackedPid: null,
    processInfo,
    recheckedProcessInfo: { ...processInfo },
    healthState: 'busy',
    expected,
  }), { action: 'cleanup', reason: 'expected-unhealthy-memtrace' });

  assert.equal(evaluateMemtracePortOwnerCleanup({
    ownerPid: 3030,
    trackedPid: 3030,
    processInfo,
    recheckedProcessInfo: { ...processInfo },
    healthState: 'busy',
    expected,
  }).action, 'error');

  assert.deepEqual(evaluateMemtracePortOwnerCleanup({
    ownerPid: 3030,
    trackedPid: null,
    processInfo,
    recheckedProcessInfo: { ...processInfo },
    healthState: 'healthy',
    expected,
  }), { action: 'attach', reason: 'healthy-memtrace' });

  assert.equal(evaluateMemtracePortOwnerCleanup({
    ownerPid: 3030,
    trackedPid: null,
    processInfo,
    recheckedProcessInfo: { ...processInfo, commandLine: '"C:\\Other\\server.exe"' },
    healthState: 'busy',
    expected,
  }).reason, 'pid-reuse-or-identity-changed');

  assert.equal(evaluateMemtracePortOwnerCleanup({
    ownerPid: 3030,
    trackedPid: null,
    processInfo: {
      pid: 3030,
      executablePath: 'C:\\Other\\server.exe',
      commandLine: '"C:\\Other\\server.exe"',
      creationDate: '20260707120000.000000-000',
    },
    recheckedProcessInfo: { ...processInfo },
    healthState: 'busy',
    expected,
  }).reason, 'unexpected-process');
});

test('does not treat connection-refused port as free until bind is verified', () => {
  assert.deepEqual(classifyMemtracePortAvailability({
    probeState: 'free',
    ownerPid: null,
    bindAvailable: false,
  }), { state: 'occupied', reason: 'bind-refused' });

  assert.deepEqual(classifyMemtracePortAvailability({
    probeState: 'free',
    ownerPid: null,
    bindAvailable: true,
  }), { state: 'free', reason: 'bind-confirmed' });

  assert.deepEqual(classifyMemtracePortAvailability({
    probeState: 'free',
    ownerPid: 51552,
    bindAvailable: true,
  }), { state: 'free', reason: 'bind-confirmed' });
});

test('classifies immediate non-zero Memtrace port-bind exit as startup failure', () => {
  const failure = classifyMemtraceImmediateExitFailure({
    code: 1,
    signal: null,
    output: 'UI server - Error: Could not bind UI server on port 3030 - it may already be in use. os error 10048',
  });

  assert.equal(failure.kind, 'port-conflict');
  assert.match(failure.message, /port 3030 is being used by another program/);
  assert.equal(failure.message, MEMTRACE_PORT_CONFLICT_MESSAGE);
});

test('uses a distinct phantom port-owner message when no process can be found', () => {
  assert.match(MEMTRACE_PHANTOM_PORT_MESSAGE, /stuck network resource/);
  assert.match(MEMTRACE_PHANTOM_PORT_MESSAGE, /Restarting your computer usually fixes this/);
  assert.doesNotMatch(MEMTRACE_PHANTOM_PORT_MESSAGE, /another program/);
  assert.notEqual(MEMTRACE_PHANTOM_PORT_MESSAGE, MEMTRACE_PORT_CONFLICT_MESSAGE);
});

test('spawn-env retry-failed marker no longer aborts before spawning daemon', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const buildEnvAt = source.indexOf('const memtraceEnv = await _buildMemtraceSpawnEnv();');
  const spawnAt = source.indexOf('_memtraceChild = spawn(', buildEnvAt);
  const removedAbortAt = source.indexOf("_setMemtraceDaemonState({ pid: null, ownedBySpawn: false, status: 'unknown' }, false);", buildEnvAt);

  assert.notEqual(buildEnvAt, -1, 'Memtrace env should be built before daemon spawn');
  assert.notEqual(spawnAt, -1, 'Daemon spawn call should still exist after env build');
  assert.equal(removedAbortAt === -1 || removedAbortAt > spawnAt, true, 'retry-failed env must not return before spawn');
  assert.match(source.slice(buildEnvAt, spawnAt), /continuing with local fallback environment/);
});

test('Memtrace stale port cleanup never kills from port occupancy alone', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const cleanupStart = source.indexOf('async function _tryCleanStaleMemtracePortOwner');
  assert.notEqual(cleanupStart, -1, 'cleanup helper should exist');
  const cleanupEnd = source.indexOf('\nfunction _runMemtraceStartupPortCleanupOnce', cleanupStart);
  assert.notEqual(cleanupEnd, -1, 'cleanup helper should be bounded');
  const cleanupBlock = source.slice(cleanupStart, cleanupEnd);

  const identityAt = cleanupBlock.indexOf('const identity = await _getProcessIdentity(pid);');
  const evaluateAt = cleanupBlock.indexOf('evaluateMemtracePortOwnerCleanup({');
  const cleanupDecisionAt = cleanupBlock.indexOf("if (decision.action !== 'cleanup')");
  const killAt = cleanupBlock.indexOf("await _killMemtraceDaemonAndSidecars(pid, 'stale-port-cleanup')");

  assert.ok(identityAt !== -1 && identityAt < killAt, 'process identity must be checked before killPid');
  assert.ok(evaluateAt !== -1 && evaluateAt < killAt, 'cleanup decision must use evaluateMemtracePortOwnerCleanup before killPid');
  assert.ok(cleanupDecisionAt !== -1 && cleanupDecisionAt < killAt, 'killPid must be reachable only after cleanup action');
  assert.match(cleanupBlock, /MEMTRACE_PHANTOM_PORT_MESSAGE/);
  assert.match(cleanupBlock, /_verifyMemtracePortBindable\(\)/);
  assert.match(cleanupBlock, /decideMemtraceRecordedOwnerAction\(/);
  assert.match(cleanupBlock, /classifyMemtraceLivenessState\(/);
  assert.doesNotMatch(cleanupBlock, /_probeMemtraceHealth\(/);
});

test('seize preflight uses /api/repos liveness and never uses /api/health to kill a recorded owner', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const preflightStart = source.indexOf('async function _preflightMemtraceDaemonBeforeSpawn');
  const seizeStart = source.indexOf('if (_memtraceSeizeAndOwnEnabled())', preflightStart);
  const standardPreflightAt = source.indexOf('\n  let probe = ', preflightStart);
  assert.notEqual(preflightStart, -1, 'seize preflight helper should exist');
  assert.notEqual(seizeStart, -1, 'seize preflight branch should exist');
  assert.notEqual(standardPreflightAt, -1, 'standard preflight boundary should exist');
  const seizeBlock = source.slice(seizeStart, standardPreflightAt);

  assert.match(seizeBlock, /decideMemtraceRecordedOwnerAction\(/);
  assert.match(seizeBlock, /_probeMemtraceLiveness\(4000\)/);
  assert.match(seizeBlock, /classifyMemtraceLivenessState\(/);
  assert.match(seizeBlock, /pid alive, probes timing out — assuming indexing/);
  assert.doesNotMatch(seizeBlock, /_probeMemtraceHealth\(/);
});

test('post-crash Memtrace recovery can bypass only the idle gate after bounded deferral', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const helperStart = source.indexOf('function _shouldBypassMemtraceIdleGate');
  const helperEnd = source.indexOf('\nfunction _memtraceIdleGateRemainingMinutes', helperStart);
  const helperBlock = source.slice(helperStart, helperEnd);
  const scheduleStart = source.indexOf('function _scheduleMemtraceAutoStartAfterDashboard');
  assert.notEqual(scheduleStart, -1, 'Memtrace dashboard scheduler should exist');
  const scheduleEnd = source.indexOf('\nasync function _stopMemtraceDaemon', scheduleStart);
  assert.notEqual(scheduleEnd, -1, 'Memtrace scheduler block should be bounded');
  const scheduleBlock = source.slice(scheduleStart, scheduleEnd);

  assert.match(scheduleBlock, /_probeServerIdleForBackgroundWork\(\)/);
  assert.match(scheduleBlock, /_shouldBypassMemtraceIdleGate\(idle, autoStartOptions\)/);
  assert.equal(
    source.match(/_shouldBypassMemtraceIdleGate\(idle, autoStartOptions\)/g)?.length,
    1,
    'the single supervised retry loop should own the idle-gate decision',
  );
  assert.match(helperBlock, /shouldBypassMemtraceIdleGateForCrashRecovery\(\{/);
  assert.match(helperBlock, /recoveryRequestedAt: autoStartOptions\.crashRecoveryRequestedAt/);
  assert.match(helperBlock, /MEMTRACE_CRASH_RECOVERY_IDLE_BYPASS_AFTER_MS/);
  assert.match(scheduleBlock, /restarting despite Orbit still being busy/);
  assert.ok(
    scheduleBlock.indexOf('_shouldBypassMemtraceIdleGate') < scheduleBlock.indexOf('_startMemtraceAutoStart().then'),
    'bounded crash-recovery bypass should proceed into the existing auto-start path',
  );
});

test('enabled Memtrace auto-start has a bounded busy-queue bypass while retaining preflight', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const helperStart = source.indexOf('function _shouldBypassMemtraceIdleGate');
  const helperEnd = source.indexOf('\nfunction _memtraceIdleGateRemainingMinutes', helperStart);
  const helperBlock = source.slice(helperStart, helperEnd);
  const scheduleStart = source.indexOf('function _scheduleMemtraceAutoStartAfterDashboard');
  const scheduleEnd = source.indexOf('\nasync function _stopMemtraceDaemon', scheduleStart);
  const scheduleBlock = source.slice(scheduleStart, scheduleEnd);

  assert.match(source, /MEMTRACE_ENABLED_IDLE_BYPASS_AFTER_MS = 10 \* 60 \* 1000/);
  assert.match(scheduleBlock, /_memtraceEnabledAutoStartRequestedAt = Date\.now\(\)/);
  assert.match(scheduleBlock, /_shouldBypassMemtraceIdleGate\(idle, autoStartOptions\)/);
  assert.match(helperBlock, /MEMTRACE_ENABLED_IDLE_BYPASS_AFTER_MS/);
  assert.match(scheduleBlock, /starting despite busy queue after \$\{waitedMs\}ms idle-gate wait/);
  assert.match(source, /Starting in ≤\$\{remainingMinutes\} min, waiting for queue idle\./);
  assert.ok(
    scheduleBlock.indexOf("_preflightMemtraceDaemonBeforeSpawn({ source: 'idle-gated-retry' })") < scheduleBlock.indexOf('_startMemtraceAutoStart().then'),
    'enabled busy-queue bypass must retain preflight before spawning',
  );
  assert.match(source, /function _resetDeferredMemtraceAutoStart\([\s\S]*_memtraceEnabledAutoStartRequestedAt = null/);
});

test('server state transitions preserve a pending Memtrace start while explicit lifecycle resets clear it', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const resetStart = source.indexOf('function _resetDeferredMemtraceAutoStart');
  const resetBlock = source.slice(resetStart, source.indexOf('\nfunction _scheduleDeferredMemtraceAutoStart', resetStart));
  const stateChangeStart = source.indexOf('// When server comes online, load the dashboard');
  const stateChangeBlock = source.slice(stateChangeStart, source.indexOf('\n  });', stateChangeStart) + 5);
  const signInCatchUpStart = source.indexOf("if (_signInComplete && (getServerState() === 'online'");
  const signInCatchUpBlock = source.slice(signInCatchUpStart, source.indexOf('\n\n  if (_needsSignIn)', signInCatchUpStart));
  const settingsStart = source.indexOf("ipcMain.handle('memtrace:setEnabled'");
  const settingsBlock = source.slice(settingsStart, source.indexOf('\n});', settingsStart) + 4);
  const crashRecoveryStart = source.indexOf('if (shouldScheduleCrashRecovery)');
  const crashRecoveryBlock = source.slice(crashRecoveryStart, source.indexOf("\n    _memtraceChild.once('error'", crashRecoveryStart));
  const preservingCall = /_resetDeferredMemtraceAutoStart\(\{\s*preserveEnabledAutoStartRequest:\s*true\s*}\);/;

  assert.match(resetBlock, /preserveEnabledAutoStartRequest/, 'reset helper must support preserving only the enabled auto-start clock');
  assert.doesNotMatch(stateChangeBlock, /_resetDeferredMemtraceAutoStart\(/, 'online/degraded transitions must not discard an already-pending lifecycle timer');
  assert.match(signInCatchUpBlock, preservingCall, 'sign-in catch-up must preserve the enabled auto-start request clock');
  assert.equal((source.match(new RegExp(preservingCall.source, 'g')) || []).length, 1, 'only initial sign-in catch-up may reset while preserving the enabled auto-start clock');
  assert.equal((settingsBlock.match(/_resetDeferredMemtraceAutoStart\(\);/g) || []).length, 2, 'Memtrace ON/OFF toggles must keep full reset semantics');
  assert.match(crashRecoveryBlock, /_resetDeferredMemtraceAutoStart\(\);/, 'runtime crash recovery must keep full reset semantics');
  assert.match(resetBlock, /_memtraceAutoStartFired = false;[\s\S]*_memtraceAutoStartPromise = null;/, 'both reset modes must keep the per-boot auto-start reset');
});

test('fresh-boot Memtrace auto-start does not pass crash-recovery bypass metadata', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.match(source, /_dispatchAuthenticatedDashboardHandoffs\('already-loaded dashboard-ready'\)/);
  assert.match(source, /_scheduleMemtraceAutoStartAfterDashboard\('loadDashboard resolved'\)/);
  assert.match(source, /_scheduleMemtraceAutoStartAfterDashboard\('setup loadDashboard resolved'\)/);
  assert.doesNotMatch(source, /_scheduleMemtraceAutoStartAfterDashboard\('(?:loadDashboard resolved|setup loadDashboard resolved)', \{/);
});

test('post-crash idle bypass still reuses Memtrace port and identity preflight before spawn', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const exitStart = source.indexOf("_memtraceChild.once('exit'");
  assert.notEqual(exitStart, -1, 'Memtrace exit handler should exist');
  const exitEnd = source.indexOf("\n    _memtraceChild.once('error'", exitStart);
  assert.notEqual(exitEnd, -1, 'Memtrace exit handler should be bounded');
  const exitBlock = source.slice(exitStart, exitEnd);

  assert.match(exitBlock, /shouldScheduleCrashRecovery = !failure/);
  assert.match(exitBlock, /!_memtraceExpectedStopInProgress/);
  assert.match(exitBlock, /code !== 0 \|\| !!signal/);
  assert.match(exitBlock, /wasRunningSuccessfully/);
  assert.match(exitBlock, /_scheduleMemtraceAutoStartAfterDashboard\('runtime crash recovery', \{/);

  const autoStartStart = source.indexOf('async function _startMemtraceAutoStart');
  assert.notEqual(autoStartStart, -1, 'Memtrace auto-start function should exist');
  const autoStartEnd = source.indexOf('\nfunction _resetDeferredMemtraceAutoStart', autoStartStart);
  assert.notEqual(autoStartEnd, -1, 'Memtrace auto-start function should be bounded');
  const autoStartBlock = source.slice(autoStartStart, autoStartEnd);
  assert.match(autoStartBlock, /await _startMemtraceDaemon\(\)/);

  const lockedStart = source.indexOf('async function _startMemtraceDaemonLocked');
  assert.notEqual(lockedStart, -1, 'Memtrace locked daemon start should exist');
  const lockedEnd = source.indexOf('\n\/\/ ── Memtrace status polling', lockedStart);
  assert.notEqual(lockedEnd, -1, 'Memtrace locked daemon start should be bounded');
  const lockedBlock = source.slice(lockedStart, lockedEnd);
  const portCheckAt = lockedBlock.indexOf('const portCheck = await _classifyMemtracePortAfterProbe(probe);');
  const cleanupAt = lockedBlock.indexOf('_tryCleanStaleMemtracePortOwner(ownerPid, probe)');
  const spawnAt = lockedBlock.indexOf('_memtraceChild = spawn(');

  assert.ok(portCheckAt !== -1 && portCheckAt < spawnAt, 'port availability classification must run before spawn');
  assert.ok(cleanupAt !== -1 && cleanupAt < spawnAt, 'stale PID identity cleanup must run before spawn');
  assert.match(lockedBlock.slice(0, spawnAt), /_acquireMemtraceSpawnLock\(\)/);
});

test('single Memtrace supervisor preserves preflight and schedules retries after blocked attempts', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const schedulerStart = source.indexOf('function _scheduleMemtraceAutoStartAfterDashboard');
  const schedulerEnd = source.indexOf('\nasync function _stopMemtraceDaemon', schedulerStart);
  const schedulerBlock = source.slice(schedulerStart, schedulerEnd);

  assert.doesNotMatch(source, /MEMTRACE_AUTO_START_MAX_ATTEMPTS/);
  assert.doesNotMatch(source, /_armMemtraceFallbackAutoStart/);
  assert.match(schedulerBlock, /Replaces the old five-attempt scheduler and its separate fallback timer/);
  assert.match(schedulerBlock, /preflight\.action === 'defer' \|\| preflight\.action === 'blocked'/);
  assert.match(schedulerBlock, /retry remains scheduled/);
  assert.match(schedulerBlock, /shouldScheduleMemtraceAutoStartRetry/);
  const idlePreflightAt = schedulerBlock.indexOf("_preflightMemtraceDaemonBeforeSpawn({ source: 'idle-gated-retry' })");
  const attachedReturnAt = schedulerBlock.indexOf("if (preflight.action === 'attached' ||", idlePreflightAt);
  const autoStartAt = schedulerBlock.indexOf('_startMemtraceAutoStart().then');
  assert.ok(idlePreflightAt !== -1 && idlePreflightAt < autoStartAt, 'each retry must live-preflight before auto-start can spawn');
  assert.ok(attachedReturnAt !== -1 && attachedReturnAt < autoStartAt, 'supervision stops once a live owner is attached');
});

test('Memtrace lifecycle auto-start timers stay referenced until reset clears them', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const schedulerStart = source.indexOf('function _scheduleMemtraceAutoStartAfterDashboard');
  const schedulerEnd = source.indexOf('\nasync function _stopMemtraceDaemon', schedulerStart);
  assert.notEqual(schedulerStart, -1, 'idle scheduler should exist');
  assert.notEqual(schedulerEnd, -1, 'scheduler block should be bounded');

  const schedulerBlock = source.slice(schedulerStart, schedulerEnd);
  assert.doesNotMatch(
    schedulerBlock,
    /_memtrace(?:Fallback|Deferred)AutoStartTimer\.unref/,
    'an unref\'ed Electron main-process lifecycle timer can be skipped while only native handles remain',
  );

  const resetStart = source.indexOf('function _resetDeferredMemtraceAutoStart');
  const resetEnd = source.indexOf('\nfunction _shouldBypassMemtraceIdleGate', resetStart);
  const resetBlock = source.slice(resetStart, resetEnd);
  assert.match(resetBlock, /clearTimeout\(_memtraceDeferredAutoStartTimer\)/);
});

test('Memtrace auto-start attaches from live health even when shared state is stale', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const autoStartStart = source.indexOf('async function _startMemtraceAutoStart');
  assert.notEqual(autoStartStart, -1, 'auto-start function should exist');
  const autoStartEnd = source.indexOf('\nfunction _resetDeferredMemtraceAutoStart', autoStartStart);
  assert.notEqual(autoStartEnd, -1, 'auto-start function should be bounded');
  const autoStartBlock = source.slice(autoStartStart, autoStartEnd);

  const preflightAt = autoStartBlock.indexOf("_preflightMemtraceDaemonBeforeSpawn({ source: 'auto-start' })");
  const startAt = autoStartBlock.indexOf('await _startMemtraceDaemon()');

  assert.ok(preflightAt !== -1 && preflightAt < startAt, 'auto-start must live-preflight before daemon start');
  assert.doesNotMatch(autoStartBlock, /sharedState\?\.pid && sharedState\.status === 'healthy'/);
  assert.match(autoStartBlock.slice(preflightAt, startAt), /preflight\.action !== 'proceed'\) return/);

  const preflightStart = source.indexOf('async function _preflightMemtraceDaemonBeforeSpawn');
  assert.notEqual(preflightStart, -1, 'live preflight helper should exist');
  const preflightEnd = source.indexOf('\nasync function _startMemtraceDaemon', preflightStart);
  assert.notEqual(preflightEnd, -1, 'live preflight helper should be bounded');
  const preflightBlock = source.slice(preflightStart, preflightEnd);

  assert.match(preflightBlock, /const sharedState = _readMemtraceSharedState\(\)/);
  assert.match(preflightBlock, /let probe = await _probeMemtraceHealth\(probeTimeoutMs\)/);
  assert.match(preflightBlock, /if \(probe\.state === 'healthy' \|\| portCheck\.availability\.state === 'healthy'\)/);
  assert.match(preflightBlock, /_attachLiveMemtraceDaemonIfWorkspaceMatches\(\{ source, sharedState, ownerPid: portCheck\.ownerPid/);

  const attachStart = source.indexOf('function _attachToLiveMemtraceDaemon');
  assert.notEqual(attachStart, -1, 'live attach helper should exist');
  const attachEnd = source.indexOf('\nasync function _preflightMemtraceDaemonBeforeSpawn', attachStart);
  assert.notEqual(attachEnd, -1, 'live attach helper should be bounded');
  const attachBlock = source.slice(attachStart, attachEnd);
  assert.match(attachBlock, /status: 'healthy'/);
  assert.match(attachBlock, /preserveExistingOwner: false/);
});
