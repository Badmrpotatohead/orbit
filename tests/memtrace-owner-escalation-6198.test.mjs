import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  appendMemtraceResourceObservation,
  buildMemtraceOwnerEscalationWarning,
  decideMemtraceRecordedOwnerAction,
  evaluateMemtraceSustainedResourceUse,
} from '../src/memtrace-startup-helpers.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';

const HOUR = 60 * 60 * 1000;
const require = createRequire(import.meta.url);
const { withWorkspaceEvidence } = require('../electron/async-process-inspection.cjs');

function runawaySamples({ start = 0, cpuPercent = 260 } = {}) {
  return [0, 20, 40].map(minutes => ({
    at: start + minutes * 60_000,
    cpuSeconds: (minutes * 60 * cpuPercent) / 100,
    rssBytes: 512 * 1024 * 1024,
  }));
}

test('#6198 expected live owners remain adopted and dead owners remain seizable', () => {
  assert.deepEqual(decideMemtraceRecordedOwnerAction({
    recordedOwnerPid: 41,
    portOwnerPid: 41,
    recordedOwnerAlive: true,
    recordedOwnerIsExpected: true,
    protectionStartedAt: new Date(10 * HOUR).toISOString(),
    now: 10 * HOUR + 10 * 60_000,
  }), { action: 'adopt', reason: 'recorded-owner-alive', withinGrace: true });
  assert.deepEqual(decideMemtraceRecordedOwnerAction({
    recordedOwnerPid: 41,
    portOwnerPid: 41,
    recordedOwnerAlive: false,
  }), { action: 'seize', reason: 'recorded-owner-dead' });
});

test('#6198 a single resource sample never constitutes runaway evidence', () => {
  assert.deepEqual(evaluateMemtraceSustainedResourceUse({
    samples: [{ at: 0, cpuSeconds: 999_999, rssBytes: 1_000_000_000 }],
  }), { sustained: false, sampleCount: 1, windowMs: 0, averageCpuPercent: null, rssBytes: 1_000_000_000 });
  assert.equal(evaluateMemtraceSustainedResourceUse({ samples: runawaySamples() }).sustained, true);
});

test('#6198 observations reset for a different pid and retain a bounded sample history', () => {
  const first = appendMemtraceResourceObservation(null, { pid: 6373, now: 1, facts: { cpuSeconds: 1, rssBytes: 2 } });
  const replacement = appendMemtraceResourceObservation(first, { pid: 7000, now: HOUR, facts: { cpuSeconds: 3, rssBytes: 4 } });
  assert.equal(replacement.pid, 7000);
  assert.equal(replacement.resourceSamples.length, 1);
  assert.equal(Date.parse(replacement.firstObservedAt), HOUR);
});

test('#6198 pid 6373 replay escalates after two days and produces an admitted Needs You warning', () => {
  const now = 55 * HOUR;
  const decision = decideMemtraceRecordedOwnerAction({
    recordedOwnerPid: 6373,
    portOwnerPid: 6373,
    recordedOwnerAlive: true,
    recordedOwnerIsExpected: false,
    identityUnverifiedSince: new Date(now - 55 * HOUR).toISOString(),
    resourceSamples: runawaySamples({ start: now - HOUR, cpuPercent: 260 }),
    now,
  });
  assert.equal(decision.action, 'escalate');
  assert.equal(decision.unverifiedForMs, 55 * HOUR);
  assert.equal(decision.resourceEvidence.sustained, true);
  assert.equal(decision.resourceEvidence.averageCpuPercent, 260);

  const warning = buildMemtraceOwnerEscalationWarning({
    pid: 6373,
    escalatedAt: new Date(now).toISOString(),
    unverifiedForMs: decision.unverifiedForMs,
    resourceEvidence: decision.resourceEvidence,
  });
  assert.match(warning.reason, /Pid 6373/);
  assert.match(warning.reason, /55h 0m/);
  assert.match(warning.reason, /260\.0% average CPU/);
  assert.match(warning.reason, /taskkill \/PID 6373/);
  const inventory = buildNeedsYouInventory({ operatorWarnings: [warning] });
  assert.equal(inventory.needsYou.length, 0);
  assert.equal(inventory.reference.length, 1);
  assert.equal(inventory.reference[0].key, 'memtrace-owner-unverifiable:6373');
});

test('#6198 bounded escalation backs startup retries off without adding a kill path', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const preflight = source.slice(
    source.indexOf('async function _preflightMemtraceDaemonBeforeSpawn'),
    source.indexOf('async function _startMemtraceDaemon'),
  );
  assert.match(preflight, /recorded-owner-escalated-backoff/);
  assert.match(preflight, /Date\.now\(\) < backoffUntil/);
  const escalationBranch = source.slice(
    source.indexOf("if (recordedOwner.action === 'escalate')"),
    source.indexOf("if (!identity)", source.indexOf("if (recordedOwner.action === 'escalate')")),
  );
  assert.match(escalationBranch, /backoffUntil/);
  assert.doesNotMatch(escalationBranch, /killPid|_killMemtraceDaemonAndSidecars|_seizeMemtracePort/);
});

test('#6582 named-workspace repair is explicit and preserves configured launch arguments', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const restartHandler = source.slice(
    source.indexOf("ipcMain.handle('memtrace:restartDaemon'"),
    source.indexOf("ipcMain.handle('memtrace:runQuickAction'"),
  );
  const preflight = source.slice(
    source.indexOf('async function _preflightMemtraceDaemonBeforeSpawn'),
    source.indexOf('async function _startMemtraceDaemon'),
  );
  const launch = source.slice(
    source.indexOf('async function _getMemtraceWorkspaceArgs'),
    source.indexOf('function _workspaceIdentityMessage'),
  );
  const poll = source.slice(
    source.indexOf('async function _pollMemtraceStatus'),
    source.indexOf('\nasync function startImageStudio'),
  );
  const processInfoCache = source.slice(
    source.indexOf('async function _getCachedMemtraceWorkspaceProcessInfo'),
    source.indexOf('async function _getMemtraceProcessFacts'),
  );

  assert.match(restartHandler, /_startMemtraceDaemon\(\{ explicitRepair: true \}\)/);
  assert.doesNotMatch(restartHandler, /_stopMemtraceDaemon\(/);
  assert.match(preflight, /explicit repair stopping verified conflicting owner/);
  assert.match(preflight, /identity\.state === 'wrong'/);
  assert.match(launch, /buildMemtraceWorkspaceLaunchConfig\([\s\S]*workspaceMode: 'named'/);
  assert.match(launch, /workspaceName: memtrace\.workspaceName\.trim\(\)/);
  assert.match(poll, /validateMemtraceWorkspaceIdentity/);
  assert.match(poll, /_memtraceDaemonState\?\.pid \|\| _memtraceChild\?\.pid/);
  assert.match(poll, /_getCachedMemtraceWorkspaceProcessInfo\(ownerPid\)/);
  assert.match(poll, /processInfo,/);
  assert.match(processInfoCache, /_memtraceWorkspaceProcessInfoCache\.pid !== numericPid/);
  assert.equal((processInfoCache.match(/_getProcessIdentity\(numericPid\)/g) || []).length, 1);
  assert.match(poll, /workspaceIdentity\.state !== 'correct'/);
  assert.doesNotMatch(poll, /_memtraceLastHealthyAt = Date\.now\(\);[\s\S]*validateMemtraceWorkspaceIdentity/);
});

test('#6746 process inspection extracts both Memtrace workspace argument forms', () => {
  assert.equal(withWorkspaceEvidence({
    commandLine: 'memtrace.exe start --workspace core --no-browser',
  }).workspace, 'core');
  assert.equal(withWorkspaceEvidence({
    commandLine: 'memtrace.exe start --workspace="core team" --no-browser',
  }).workspace, 'core team');
});

test('#6952 owner-routed freshness observes exact failed preconditions and does not gate on a slow port scan', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const observer = source.slice(
    source.indexOf('async function _observeLiveMemtraceWorkspaceIdentity'),
    source.indexOf('async function _assertLiveMemtraceWorkspaceIdentity'),
  );
  const resolver = source.slice(
    source.indexOf('async function _resolveMemtraceIdentityOwnerPid'),
    source.indexOf('async function _getProcessIdentity'),
  );
  const ownerOperation = source.slice(
    source.indexOf('async function _runMemtraceOwnerRoutedOperation'),
    source.indexOf('async function _refreshMemtraceFreshnessRepository'),
  );

  assert.match(observer, /failedPrecondition: 'probe'/);
  assert.match(observer, /failedPrecondition: 'reposResult'/);
  assert.match(observer, /_resolveMemtraceIdentityOwnerPid\(ownerPid\)/);
  assert.match(resolver, /tracked-daemon-child/);
  assert.match(resolver, /cached-port-scan/);
  assert.match(resolver, /port-scan-timeout/);
  assert.match(ownerOperation, /log: orbitStartupLog/);
  assert.match(source, /owner verification failed: \$\{JSON\.stringify/);
});
