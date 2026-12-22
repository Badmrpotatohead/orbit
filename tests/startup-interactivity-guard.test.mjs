import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const root = process.cwd();
const mainSource = readFileSync(join(root, 'electron', 'main.js'), 'utf8');
const serverSource = readFileSync(join(root, 'src', 'server.js'), 'utf8');
const queueRouteSource = readFileSync(join(root, 'src', 'routes', 'queue.js'), 'utf8');
const metricsSource = readFileSync(join(root, 'src', 'system-metrics.js'), 'utf8');

describe('startup interactivity guards', () => {
  it('does not tell a loaded localhost dashboard that the server is offline', () => {
    const loadStart = mainSource.indexOf('async function loadDashboard(window, port)');
    assert.notEqual(loadStart, -1, 'loadDashboard should exist');
    const loadEnd = mainSource.indexOf('\nfunction showCrashScreen', loadStart);
    assert.notEqual(loadEnd, -1, 'loadDashboard should be bounded');
    const loadBlock = mainSource.slice(loadStart, loadEnd);

    assert.match(loadBlock, /\['idle', 'offline', 'starting'\]\.includes\(currentState\) \? 'online' : currentState/);
    assert.match(loadBlock, /sent server:stateChanged=\$\{rendererState\} to new page \(source=\$\{currentState\}\)/);
    assert.doesNotMatch(loadBlock, /send\('server:stateChanged', currentState\)/);
  });

  it('defers heavy startup background work behind dashboard-ready plus a settle window', () => {
    assert.match(serverSource, /function runAfterDashboardIdle/);
    assert.match(serverSource, /event loop degraded/);

    const prewarmStart = serverSource.indexOf('Pre-warm completion-entry caches for all projects');
    assert.notEqual(prewarmStart, -1, 'completion prewarm block should exist');
    const prewarmEnd = serverSource.indexOf('// #3387 Phase 2a', prewarmStart);
    assert.notEqual(prewarmEnd, -1, 'completion prewarm block should be bounded');
    const prewarmBlock = serverSource.slice(prewarmStart, prewarmEnd);

    assert.match(prewarmBlock, /runAfterDashboardIdle\(/);
    assert.match(prewarmBlock, /completion-entry cache pre-warm/);
    assert.match(prewarmBlock, /initialDelayMs: 10 \* 60 \* 1000/);
    assert.doesNotMatch(prewarmBlock, /\}, 60000\)/);

    const autostashStart = serverSource.indexOf('Idle maintenance only');
    assert.notEqual(autostashStart, -1, 'autostash cleanup block should exist');
    const autostashEnd = serverSource.indexOf('// Inspects stash@{0} freshness', autostashStart);
    assert.notEqual(autostashEnd, -1, 'autostash cleanup block should be bounded');
    const autostashBlock = serverSource.slice(autostashStart, autostashEnd);

    assert.match(autostashBlock, /runAfterDashboardIdle\(/);
    assert.match(autostashBlock, /orphaned autostash cleanup/);
    assert.match(autostashBlock, /initialDelayMs: 15 \* 60 \* 1000/);
    assert.doesNotMatch(autostashBlock, /120000/);

    assert.match(serverSource, /daily-counts snapshot cold build/);
    assert.match(serverSource, /requestTerminalAgentProcessCleanup/);
    assert.doesNotMatch(serverSource, /runZombieSweep/);
    assert.match(serverSource, /git push-backlog sweep/);
    assert.match(serverSource, /claude quota boot poll/);
    assert.match(serverSource, /reconcile\+integrity startup sweep/);
    assert.match(serverSource, /memtrace project registration startup/);
    assert.match(serverSource, /projection cache startup warm/);
    assert.match(serverSource, /\.memdb size scan deferred/);
    assert.doesNotMatch(serverSource, /setImmediate\(\(\) => \{ void _pollMemtraceDbSize\(\); \}\)/);

    const claudeStart = serverSource.indexOf('function startClaudeUsageScheduler');
    assert.notEqual(claudeStart, -1, 'Claude quota scheduler should exist');
    const claudeEnd = serverSource.indexOf('// ── #4032', claudeStart);
    assert.notEqual(claudeEnd, -1, 'Claude quota scheduler should be bounded');
    const claudeBlock = serverSource.slice(claudeStart, claudeEnd);

    assert.match(claudeBlock, /runAfterDashboardIdle\(/);
    assert.match(claudeBlock, /_eventLoopHealthSnapshot\(\)/);
    assert.doesNotMatch(claudeBlock, /_ensureClaudePersistentSession\(\)\.catch/);

    const integrityStart = serverSource.indexOf('const requestReconcileStartup');
    assert.notEqual(integrityStart, -1, 'integrity startup sweep should be idle-gated');
    const integrityEnd = serverSource.indexOf('async function _runOrbitStorageRetention', integrityStart);
    assert.notEqual(integrityEnd, -1, 'integrity scheduler should be bounded');
    const integrityBlock = serverSource.slice(integrityStart, integrityEnd);

    assert.match(integrityBlock, /_bootReadinessGate\.request\('reconcile\+integrity'/);
    assert.doesNotMatch(integrityBlock, /initialDelayMs: 15 \* 60 \* 1000/);
    assert.match(integrityBlock, /_eventLoopHealthSnapshot\(\)/);
    assert.doesNotMatch(integrityBlock, /setTimeout\(\(\) => \{ void _runReconcileAndIntegritySweep\('startup'\); \}, 45000\)/);

    assert.match(metricsSource, /runAfterDashboardIdle/);
    assert.match(metricsSource, /metrics initial slow sample/);
    assert.match(metricsSource, /metrics baseline startup refresh/);
    assert.match(metricsSource, /shouldDeferHeavySample\('slow sample'\)/);

    // #4718 — the completion-log overlay skip is readiness-scoped and short-capped
    // (NOT a fixed multi-minute wall clock). The old 3-minute grace is gone.
    assert.doesNotMatch(queueRouteSource, /QUEUE_ALL_COMPLETION_LOG_STARTUP_GRACE_MS = 3 \* 60 \* 1000/);
    assert.match(queueRouteSource, /QUEUE_ALL_COMPLETION_LOG_READINESS_CAP_MS = \d+ \* 1000/);
    assert.match(queueRouteSource, /_queueAllCompletionLogOverlayReady/);
    assert.match(queueRouteSource, /shouldSkipQueueAllCompletionLogOverlay/);
    assert.match(queueRouteSource, /preferActiveOnly: true/);
    assert.match(serverSource, /preferActiveOnly/);

    const samplerStart = metricsSource.indexOf('export function startSampler');
    assert.notEqual(samplerStart, -1, 'system metrics sampler should exist');
    const samplerEnd = metricsSource.indexOf('\nexport function stopSampler', samplerStart);
    assert.notEqual(samplerEnd, -1, 'system metrics sampler should be bounded');
    const samplerBlock = metricsSource.slice(samplerStart, samplerEnd);
    assert.ok(
      samplerBlock.indexOf('metrics initial slow sample') < samplerBlock.indexOf('slowStartupTimer = setTimeout'),
      'dashboard-idle metrics slow sample should be the primary path before the fallback timer',
    );
  });

  it('starts Memtrace only after the dashboard is idle, not during startup', () => {
    assert.match(mainSource, /MEMTRACE_AUTO_START_IDLE_DELAY_MS = \d+ \* 60 \* 1000/);
    assert.match(mainSource, /async function _probeServerIdleForBackgroundWork/);
    assert.match(mainSource, /data\.status === 'degraded'/);
    assert.match(mainSource, /data\.eventLoop\?\.status === 'degraded'/);

    const scheduleStart = mainSource.indexOf('function _scheduleMemtraceAutoStartAfterDashboard');
    assert.notEqual(scheduleStart, -1, 'Memtrace scheduler should exist');
    const scheduleEnd = mainSource.indexOf('\nasync function _stopMemtraceDaemon', scheduleStart);
    assert.notEqual(scheduleEnd, -1, 'Memtrace scheduler should be bounded');
    const scheduleBlock = mainSource.slice(scheduleStart, scheduleEnd);

    assert.match(scheduleBlock, /deferred until Orbit is idle/);
    assert.match(scheduleBlock, /_probeServerIdleForBackgroundWork\(\)/);
    assert.match(scheduleBlock, /MEMTRACE_AUTO_START_IDLE_DELAY_MS/);
    assert.doesNotMatch(scheduleBlock, /\}, 5000\)/);
  });

  it('runs the Memtrace port-3030 cleanup preflight at startup outside the idle gate', () => {
    const cleanupStart = mainSource.indexOf('function _runMemtraceStartupPortCleanupOnce');
    assert.notEqual(cleanupStart, -1, 'startup port cleanup preflight should exist');
    const cleanupEnd = mainSource.indexOf('\nfunction _setMemtraceDaemonState', cleanupStart);
    assert.notEqual(cleanupEnd, -1, 'startup port cleanup preflight should be bounded');
    const cleanupBlock = mainSource.slice(cleanupStart, cleanupEnd);

    assert.match(cleanupBlock, /_findMemtracePortOwnerPid\(\)/);
    assert.match(cleanupBlock, /_verifyMemtracePortBindable\(\)/);
    assert.match(cleanupBlock, /_tryCleanStaleMemtracePortOwner\(ownerPid\)/);
    assert.doesNotMatch(cleanupBlock, /_probeMemtraceHealth\(/);
    assert.doesNotMatch(cleanupBlock, /_probeServerIdleForBackgroundWork\(\)/);

    const readyStart = mainSource.indexOf('app.whenReady().then(async () => {');
    assert.notEqual(readyStart, -1, 'whenReady startup body should exist');
    const cleanupCall = mainSource.indexOf('void _runMemtraceStartupPortCleanupOnce();', readyStart);
    const createWindowAt = mainSource.indexOf('const window = await createWindow();', readyStart);
    const scheduleAt = mainSource.indexOf('_scheduleMemtraceAutoStartAfterDashboard(', cleanupCall);

    assert.notEqual(cleanupCall, -1, 'startup body should kick off port cleanup');
    assert.notEqual(createWindowAt, -1, 'startup body should create the window');
    assert.notEqual(scheduleAt, -1, 'startup body should still schedule Memtrace auto-start after dashboard');
    assert.ok(cleanupCall < createWindowAt, 'port cleanup should be kicked off early in startup');
    assert.ok(cleanupCall < scheduleAt, 'port cleanup must run before idle-gated auto-start scheduling');
  });
});
