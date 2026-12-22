import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  isMemtraceCpuGovernorEnabled,
  applyMemtraceCpuGovernorEnv,
  isMemtraceDesktopReceiptsEnabled,
  parseMemtraceNotificationsState,
  shouldReassertMemtraceNotifications,
} from '../src/memtrace-startup-helpers.js';

test('CPU governor defaults ON and injects MEMTRACE_CPU_GOVERNOR=on into the spawn env', () => {
  assert.equal(isMemtraceCpuGovernorEnabled(undefined), true);
  assert.equal(isMemtraceCpuGovernorEnabled({}), true);
  assert.equal(isMemtraceCpuGovernorEnabled({ settings: {} }), true);

  const envDefault = {};
  applyMemtraceCpuGovernorEnv(envDefault, {});
  assert.equal(envDefault.MEMTRACE_CPU_GOVERNOR, 'on');

  const envExplicitOn = {};
  applyMemtraceCpuGovernorEnv(envExplicitOn, { settings: { memtraceCpuGovernorEnabled: true } });
  assert.equal(envExplicitOn.MEMTRACE_CPU_GOVERNOR, 'on');
});

test('CPU governor omits the env var entirely when explicitly disabled', () => {
  assert.equal(isMemtraceCpuGovernorEnabled({ settings: { memtraceCpuGovernorEnabled: false } }), false);
  const env = {};
  applyMemtraceCpuGovernorEnv(env, { settings: { memtraceCpuGovernorEnabled: false } });
  assert.equal('MEMTRACE_CPU_GOVERNOR' in env, false);
});

test('desktop receipts default OFF', () => {
  assert.equal(isMemtraceDesktopReceiptsEnabled(undefined), false);
  assert.equal(isMemtraceDesktopReceiptsEnabled({}), false);
  assert.equal(isMemtraceDesktopReceiptsEnabled({ settings: {} }), false);
  assert.equal(isMemtraceDesktopReceiptsEnabled({ settings: { memtraceDesktopReceiptsEnabled: true } }), true);
});

test('parseMemtraceNotificationsState reads the CLI reply defensively', () => {
  assert.equal(parseMemtraceNotificationsState('Desktop notifications: on\n'), true);
  assert.equal(parseMemtraceNotificationsState('notifications are OFF'), false);
  assert.equal(parseMemtraceNotificationsState(''), null);
  assert.equal(parseMemtraceNotificationsState('garbled output with no state'), null);
  // Never let a word that merely contains "on"/"off" match — only the whole word.
  assert.equal(parseMemtraceNotificationsState('running configuration'), null);
});

test('shouldReassertMemtraceNotifications only fires on a real, disagreeing read', () => {
  assert.equal(shouldReassertMemtraceNotifications(false, true), true);
  assert.equal(shouldReassertMemtraceNotifications(true, false), true);
  assert.equal(shouldReassertMemtraceNotifications(true, true), false);
  assert.equal(shouldReassertMemtraceNotifications(false, false), false);
  // A failed/ambiguous CLI read (null) must never be treated as a disagreement.
  assert.equal(shouldReassertMemtraceNotifications(true, null), false);
  assert.equal(shouldReassertMemtraceNotifications(false, null), false);
});

test('the CPU governor env var is injected from the single central spawn-env builder', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const buildEnvSyncStart = source.indexOf('function _buildMemtraceSpawnEnvSync()');
  assert.notEqual(buildEnvSyncStart, -1, '_buildMemtraceSpawnEnvSync should exist');
  const buildEnvSyncEnd = source.indexOf('\nasync function _fallbackImportedMemtraceLicenseToOem', buildEnvSyncStart);
  assert.notEqual(buildEnvSyncEnd, -1, '_buildMemtraceSpawnEnvSync should be boundable');
  const block = source.slice(buildEnvSyncStart, buildEnvSyncEnd);
  assert.match(block, /applyMemtraceCpuGovernorEnv\(env, loadConfig\(\)\)/);

  // Both the auto-start and manual-start/restart paths must route through the
  // one async wrapper that calls the sync builder above — never a second,
  // divergent spawn-env construction.
  const asyncBuilderMatches = source.match(/function _buildMemtraceSpawnEnv\(\)/g) || [];
  assert.equal(asyncBuilderMatches.length, 1, 'exactly one _buildMemtraceSpawnEnv definition should exist');
  const daemonSpawnCallSites = source.match(/const memtraceEnv = await _buildMemtraceSpawnEnv\(\);/g) || [];
  assert.ok(daemonSpawnCallSites.length >= 1, 'the daemon spawn path should build its env through _buildMemtraceSpawnEnv');
  assert.match(source, /buildMemtraceResourceManagedLaunch\(\s*memtraceSpawn\.command,[\s\S]*?\{ env: memtraceEnv \},\s*\)/,
    'the daemon must enforce the governor with the host scheduler, not only an advisory env var');
});

test('daemon start re-asserts Orbit-owned Memtrace settings without blocking startup', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.match(source, /void _memtraceReassertOwnedSettingsOnStart\(\);/);
  assert.match(source, /function _memtraceReassertOwnedSettingsOnStart/);
  // Setting notifications must go through the supported CLI, never a direct
  // edit of Memtrace's own config files.
  assert.match(source, /_spawnMemtraceCli\(\['notifications', enabled \? 'on' : 'off'\]/);
});

test('the panel exposes both toggles in CONTROLS with the required copy and correct defaults', () => {
  const source = readFileSync(new URL('../src/modules/memtrace-panel.js', import.meta.url), 'utf8');
  assert.match(source, /label: 'CPU governor', desc: 'Throttle background indexing to protect foreground apps; indexing runs slower\. Applies on next Memtrace restart\.'/);
  assert.match(source, /label: 'Desktop receipts', desc: 'Native notifications for agent lookups'/);
  assert.match(source, /checked: _orbitMemtraceCpuGovernorEnabled !== false/);
  assert.match(source, /checked: _orbitMemtraceDesktopReceiptsEnabled === true/);
});
