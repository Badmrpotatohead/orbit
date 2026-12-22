import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('Windows process tree kill does not pass Unix signals through node-pty wrapper', () => {
  const killStart = serverSource.indexOf('function killProcessTree(pid, child, label = \'\')');
  assert.notEqual(killStart, -1, 'killProcessTree should exist');
  const killEnd = serverSource.indexOf('function wrapPtyAsChild(ptyChild, opts = {})', killStart);
  assert.notEqual(killEnd, -1, 'killProcessTree block should be bounded');
  const killBlock = serverSource.slice(killStart, killEnd);

  assert.match(killBlock, /process\.platform !== 'win32' && child/);
  assert.doesNotMatch(killBlock, /if \(child\) \{\s*try \{ child\.kill\('SIGTERM'\)/);
  assert.match(killBlock, /taskkill \/F \/T \/PID/);
});

test('node-pty compatibility wrapper avoids signal arguments on Windows', () => {
  const wrapperStart = serverSource.indexOf('function wrapPtyAsChild(ptyChild, opts = {})');
  assert.notEqual(wrapperStart, -1, 'wrapPtyAsChild should exist');
  const killStart = serverSource.indexOf('kill(sig) {', wrapperStart);
  assert.notEqual(killStart, -1, 'wrapper kill method should exist');
  const killEnd = serverSource.indexOf('unref()', killStart);
  assert.notEqual(killEnd, -1, 'wrapper kill method should be bounded');
  const killBlock = serverSource.slice(killStart, killEnd);

  assert.match(killBlock, /process\.platform === 'win32'\) ptyChild\.kill\(\)/);
  assert.match(killBlock, /else ptyChild\.kill\(typeof sig === 'string' \? sig : 'SIGTERM'\)/);
});

test('Codex quota periodic refresh defers while the server event loop is degraded', () => {
  const refreshStart = serverSource.indexOf('async function _runPeriodicCodexQuotaRefresh()');
  assert.notEqual(refreshStart, -1, '_runPeriodicCodexQuotaRefresh should exist');
  const refreshEnd = serverSource.indexOf("log('[quota-codex] periodic autofire: spawning dedicated /status session')", refreshStart);
  assert.notEqual(refreshEnd, -1, 'refresh preflight should be bounded before spawning');
  const preflightBlock = serverSource.slice(refreshStart, refreshEnd);

  assert.match(preflightBlock, /const eventLoopHealth = _eventLoopHealthSnapshot\(\)/);
  assert.match(preflightBlock, /eventLoopHealth\.status === 'degraded'/);
  assert.match(preflightBlock, /server event loop degraded/);
});

test('AGY usage monitor opt-out suppresses hidden spawn but retains loopback polling', () => {
  assert.match(serverSource, /function _agyUsageMonitorEnabled\(\)/);
  assert.match(serverSource, /ORBIT_AGY_USAGE_MONITOR === '0'/);
  assert.match(serverSource, /ORBIT_AGY_USAGE_MONITOR === '1'/);
  assert.match(serverSource, /settings\?\.agyUsageMonitorEnabled !== false/);

  const schedulerStart = serverSource.indexOf('function startAgyUsageScheduler()');
  assert.notEqual(schedulerStart, -1, 'startAgyUsageScheduler should exist');
  const schedulerEnd = serverSource.indexOf('async function _agentProcessInventoryFromWmi(', schedulerStart);
  assert.notEqual(schedulerEnd, -1, 'startAgyUsageScheduler block should be bounded');
  const schedulerBlock = serverSource.slice(schedulerStart, schedulerEnd);

  assert.match(serverSource, /usage monitor disabled — using loopback quota discovery only/);
  assert.match(serverSource, /return await fetchAgyOnDemand\(\)/);
  assert.doesNotMatch(schedulerBlock, /_ensureAgyPersistentSession\(\)\.catch/);
  assert.match(schedulerBlock, /hidden \/usage monitor disabled by settings — scheduler will use loopback quota discovery only/);
  assert.doesNotMatch(schedulerBlock, /if \(!_agyUsageMonitorEnabled\(\)\) \{[\s\S]{0,180}return;/);
});

test('AGY headless auth wall records signed-out state instead of opening a login window', () => {
  assert.match(serverSource, /function _agyFrameLooksAuthRequired\(raw\)/);
  assert.doesNotMatch(serverSource, /_openInteractiveAgyLoginWindow/);
  assert.doesNotMatch(serverSource, /AGY_INTERACTIVE_LOGIN_COOLDOWN_MS/);

  const ensureStart = serverSource.indexOf('async function _ensureAgyPersistentSession()');
  assert.notEqual(ensureStart, -1, '_ensureAgyPersistentSession should exist');
  const ensureEnd = serverSource.indexOf('async function _probeAgyUsageFromPtyChild', ensureStart);
  assert.notEqual(ensureEnd, -1, '_ensureAgyPersistentSession block should be bounded');
  const ensureBlock = serverSource.slice(ensureStart, ensureEnd);

  assert.match(ensureBlock, /_agyFrameLooksAuthRequired\(raw\)/);
  assert.match(ensureBlock, /_recordProviderSignedOutFromFrame\('antigravity'\)/);
  assert.doesNotMatch(ensureBlock, /spawn\('cmd\.exe'/);
});

test('every provider usage probe asks the sign-in gate before spawning its CLI', () => {
  const probes = [
    ['async function refreshClaudeQuotaFromCLI(', "_providerCliMayProbe('claude'", '_probeClaudeUsageNonInteractive()'],
    ['async function refreshCodexQuotaFromLocalStatus(', "_providerCliMayProbe('codex'", 'spawnProbePtyDirect('],
    ['async function refreshAgyQuotaFromLocalUsage(', "_providerCliMayProbe('antigravity'", '_ensureAgyPersistentSession()'],
    ['async function refreshGrokQuotaFromLocalUsage(', "_providerCliMayProbe('grok'", '_ensureGrokPersistentSession()'],
  ];
  for (const [fnStart, gate, spawnCall] of probes) {
    const start = serverSource.indexOf(fnStart);
    assert.notEqual(start, -1, `${fnStart} should exist`);
    const gateAt = serverSource.indexOf(gate, start);
    const spawnAt = serverSource.indexOf(spawnCall, start);
    assert.notEqual(gateAt, -1, `${fnStart} should call the sign-in gate`);
    assert.ok(gateAt < spawnAt, `${fnStart} should check sign-in before ${spawnCall}`);
  }
});
