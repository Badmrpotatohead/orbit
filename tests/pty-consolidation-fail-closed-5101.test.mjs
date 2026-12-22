import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  launchCliWithPtyPolicy,
  markPtyUnavailableRow,
  PTY_UNAVAILABLE_USER_MESSAGE,
  ptyUnavailableUserMessage,
} from '../src/pty-launch-policy.js';

const require = createRequire(import.meta.url);
const rootPackage = require('../package.json');
const lockText = readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
const nativeProfileSource = readFileSync(new URL('../src/native-module-profiles.js', import.meta.url), 'utf8');
const nativeRebuildSource = readFileSync(new URL('../scripts/rebuild-declared-native-modules.mjs', import.meta.url), 'utf8');
const managerSource = readFileSync(new URL('../electron/pty-manager.cjs', import.meta.url), 'utf8');

test('node-pty is the only declared, locked, loaded, and unpacked PTY package', () => {
  assert.equal(rootPackage.dependencies['node-pty'], '^1.1.0');
  assert.deepEqual(Object.keys(rootPackage.dependencies).filter((name) => name.startsWith('node-pty')), ['node-pty']);
  assert.doesNotMatch(lockText, /node_modules\/node-pty-[^/]/);
  assert.match(serverSource, /_serverRequire\('node-pty'\)/);
  assert.match(managerSource, /pty = require\('node-pty'\)/);
  assert.deepEqual(rootPackage.build.asarUnpack.filter((entry) => /pty/i.test(entry)), ['node_modules/node-pty/**']);
  assert.match(rootPackage.scripts.postinstall, /rebuild-declared-native-modules\.mjs/);
  for (const moduleName of ['better-sqlite3', 'node-pty', 'keytar']) {
    assert.match(nativeProfileSource, new RegExp(`name: '${moduleName}'`));
  }
  assert.match(nativeRebuildSource, /declared\.join\(','\)/);
});

test('PTY load failure stops without invoking a headless runner and preserves raw diagnostics', async () => {
  let headlessLaunches = 0;
  let unavailable = null;
  const nativeError = new Error("Cannot find module '../build/Release/pty.node'");
  const outcome = await launchCliWithPtyPolicy({
    ptyRequested: true,
    ptyModule: null,
    ptyLoadError: nativeError,
    spawnPty: async () => assert.fail('PTY spawn must not run without a module'),
    spawnHeadless: async () => { headlessLaunches += 1; },
    onUnavailable: async (details) => { unavailable = details; },
  });

  assert.equal(outcome.stopped, true);
  assert.equal(outcome.child, null);
  assert.equal(outcome.spawnMode, null);
  assert.equal(headlessLaunches, 0);
  assert.match(outcome.ptyFallbackReason, /pty-load-failed:/);
  assert.match(outcome.ptyFallbackReason, /pty\.node/);
  assert.equal(unavailable.reason, outcome.ptyFallbackReason);
  assert.doesNotMatch(PTY_UNAVAILABLE_USER_MESSAGE, /pty\.node|node_modules|build\/Release/);
});

test('PTY spawn failure stops without invoking a headless runner', async () => {
  let headlessLaunches = 0;
  let unavailable = null;
  const nativeError = new Error('synthetic ConPTY spawn failure');
  const outcome = await launchCliWithPtyPolicy({
    ptyRequested: true,
    ptyModule: { spawn() {} },
    spawnPty: async () => { throw nativeError; },
    spawnHeadless: async () => { headlessLaunches += 1; },
    onUnavailable: async (details) => { unavailable = details; },
  });

  assert.equal(outcome.stopped, true);
  assert.equal(outcome.child, null);
  assert.equal(headlessLaunches, 0);
  assert.match(outcome.ptyFallbackReason, /pty-spawn-failed:/);
  assert.match(outcome.ptyFallbackReason, /synthetic ConPTY spawn failure/);
  assert.equal(unavailable.phase, 'spawn');
});

test('explicit headless execution remains valid', async () => {
  let ptyLaunches = 0;
  let headlessLaunches = 0;
  let unavailableCalls = 0;
  const expectedChild = { pid: 42 };
  const outcome = await launchCliWithPtyPolicy({
    ptyRequested: false,
    ptyModule: null,
    spawnPty: async () => { ptyLaunches += 1; },
    spawnHeadless: async () => { headlessLaunches += 1; return expectedChild; },
    onUnavailable: async () => { unavailableCalls += 1; },
  });

  assert.equal(outcome.stopped, false);
  assert.equal(outcome.child, expectedChild);
  assert.equal(outcome.spawnMode, 'headless');
  assert.equal(ptyLaunches, 0);
  assert.equal(headlessLaunches, 1);
  assert.equal(unavailableCalls, 0);
});

test('PTY failure marks the queue row repairable with its specific diagnostic reason', () => {
  let marked = null;
  const diagnosticReason = "pty-spawn-failed:Error: Cannot find module 'C:\\native\\conpty.node'";
  const terminalReason = markPtyUnavailableRow({
    rowId: 5101,
    diagnosticReason,
    runner: 'codex',
    outputFormat: 'stream-json',
    markLaunchNotAccepted: (...args) => { marked = args; },
  });

  assert.equal(marked[0], 5101);
  assert.equal(marked[1], ptyUnavailableUserMessage('codex', diagnosticReason));
  assert.match(marked[1], /Codex/);
  assert.match(marked[1], /terminal\/PTY component is unavailable/);
  assert.equal(marked[2].retryable, false);
  assert.equal(marked[2].launchAccepted, false);
  assert.equal(marked[2].terminalReason, terminalReason);
  assert.equal(terminalReason.state, 'PTY_UNAVAILABLE');
  assert.equal(terminalReason.retryable, false);
  assert.equal(terminalReason.evidence.spawnMode, null);
  assert.equal(terminalReason.evidence.ptyFallbackReason, diagnosticReason);
  assert.match(marked[1], /Cannot find module/);
});

test('PTY failure copy names each tier-resolved agent without hardcoding Codex', () => {
  assert.match(ptyUnavailableUserMessage('claude'), /Claude run/);
  assert.match(ptyUnavailableUserMessage('antigravity'), /Google agent run/);
  assert.match(ptyUnavailableUserMessage('codex'), /Codex run/);
});

test('server fail-closed integration marks PTY-unavailable as repairable and never falls back in PTY catches', () => {
  assert.match(spawnSource, /if \(usePTYAgents && !_agentPtyImpl\) \{/);
  assert.match(spawnSource, /_recordSpawnDecision\(null, diagnosticReason\)/);
  assert.match(spawnSource, /markPtyUnavailableRow\(\{/);
  assert.match(spawnSource, /markLaunchNotAccepted: queueMarkLaunchNotAccepted/);

  for (const runner of ['antigravity', 'codex', 'claude']) {
    const marker = `] ${runner} PTY spawn failed;`;
    assert.equal(spawnSource.includes(marker), false, `${runner} must not retain the old fallback log`);
    assert.match(spawnSource, new RegExp(`fail-closed violation: ${runner === 'antigravity' ? 'Antigravity' : runner === 'codex' ? 'Codex' : 'Claude'} headless callback reached after PTY spawn failure`));
  }
});

test('server PTY compatibility wrapper retains the used node-pty and termination surfaces', () => {
  const start = serverSource.indexOf('function wrapPtyAsChild(ptyChild, opts = {})');
  const end = serverSource.indexOf('let _agentPtyImpl = _getPtyModule();', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const wrapper = serverSource.slice(start, end);
  assert.match(wrapper, /ptyChild\.onData\(/);
  assert.match(wrapper, /ptyChild\.onExit\(/);
  assert.match(wrapper, /ptyChild\.write\(/);
  assert.match(wrapper, /ptyChild\.kill\(/);
  assert.match(wrapper, /pid: ptyChild\.pid/);
  assert.match(wrapper, /if \(event === 'close' \|\| event === 'exit'\) exitListeners\.push\(handler\)/);
  assert.match(spawnSource, /The node-pty compatibility wrapper exposes `\.on\(\)` but not `\.once\(\)`/);
  assert.match(serverSource, /app\._wrapPtyAsChildForTests = wrapPtyAsChild/);
});
