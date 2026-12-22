import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  AGENT_BROWSER_POLICY,
  MAX_AGENT_BROWSER_LAUNCH_ATTEMPTS,
  appendNodePreloadOption,
  browserAutomationMetadataFromEvent,
  prepareAgentBrowserRuntime,
  resolveAgentBrowserScope,
} from '../src/agent-browser-runtime.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOCAL_BROWSER_PRELOAD = join(REPO_ROOT, 'src', 'agent-browser-preload.cjs');

test('#8608 Mac hook IPC uses private short temp storage and transfers cleanup with the run', { skip: process.platform !== 'darwin' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-long-external-checkout-'));
  const executionRoot = join(root, 'dependency-pool', 'slot-1', 'long-checkout-name-for-the-tsx-pre-push-hook');
  const runtime = prepareAgentBrowserRuntime({ executionRoot, queueRowId: 1609,
    preloadPath: LOCAL_BROWSER_PRELOAD, inheritedNodeOptions: '' });
  let tempDir;
  try {
    await runtime.ready();
    tempDir = runtime.env.TMPDIR;
    assert.notEqual(tempDir, runtime.scopeDir);
    assert.deepEqual(runtime.readWriteDirs, [tempDir]);
    const result = spawnSync(process.execPath, ['-e', `
      const { mkdirSync } = require('node:fs');
      const { join } = require('node:path');
      const dir = join(require('node:os').tmpdir(), 'tsx-' + process.getuid());
      mkdirSync(dir, { recursive: true });
      const socket = join(dir, process.pid + '.pipe');
      const server = require('node:net').createServer();
      server.on('error', error => { console.error(error); process.exitCode = 1; });
      server.listen(socket, () => { console.log(Buffer.byteLength(socket)); server.close(); });
    `], { cwd: executionRoot, env: { ...process.env, ...runtime.env }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Number(result.stdout.trim()) < 104, result.stdout);
    const handedOff = await runtime.handoff();
    assert.equal(handedOff.socketDir, tempDir);
    assert.equal(handedOff.scopeDir, runtime.scopeDir);
    assert.equal(existsSync(tempDir), true, 'broker retains its live temp storage');
  } finally {
    runtime.close('test');
    if (tempDir) assert.equal(existsSync(tempDir), false);
    rmSync(root, { recursive: true, force: true });
  }
});

test('browser preload preserves promisified non-browser stdout and stderr', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-browser-promisify-'));
  const runtime = prepareAgentBrowserRuntime({
    executionRoot: root, queueRowId: 8249,
    preloadPath: LOCAL_BROWSER_PRELOAD,
    // Exercise this candidate's preload, replacing an inherited installed copy.
    inheritedNodeOptions: '',
  });
  const driver = join(root, 'driver.cjs');
  writeFileSync(driver, `
    const cp = require('node:child_process');
    const { promisify } = require('node:util');
    (async () => {
      const result = await promisify(cp.execFile)(process.execPath,
        ['-e', 'process.stdout.write("out"); process.stderr.write("err")']);
      const shellResult = await promisify(cp.exec)('echo shell-result');
      console.log(JSON.stringify({ ...result, shell: shellResult.stdout.trim() }));
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `);
  try {
    const result = spawnSync(process.execPath, [driver], {
      cwd: root, env: { ...process.env, ...runtime.env }, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)), { stdout: 'out', stderr: 'err', shell: 'shell-result' });
  } finally {
    runtime.close('test');
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7396 creates absolute, run-scoped browser profiles before launch', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-browser-runtime-'));
  const runtime = prepareAgentBrowserRuntime({ executionRoot: root, queueRowId: 7396, promptNumber: 7396, preloadPath: LOCAL_BROWSER_PRELOAD, inheritedNodeOptions: '' });
  try {
    assert.equal(runtime.env.ORBIT_AGENT_BROWSER_POLICY, AGENT_BROWSER_POLICY);
    assert.equal(isAbsolute(runtime.scopeDir), true);
    assert.equal(runtime.scopeDir.startsWith(resolve(root)), true);
    assert.equal(runtime.profileDirs.length, MAX_AGENT_BROWSER_LAUNCH_ATTEMPTS);
    assert.ok(runtime.profileDirs.every(profile => isAbsolute(profile) && existsSync(profile)));
    assert.equal(isAbsolute(runtime.env.ORBIT_AGENT_BROWSER_HELPER), true);
    assert.match(runtime.env.NODE_OPTIONS, /agent-browser-preload\.cjs/);
    assert.equal(runtime.env.PATH.split(process.platform === 'win32' ? ';' : ':')[0], runtime.binDir);
    assert.ok(existsSync(join(runtime.binDir, process.platform === 'win32' ? 'chrome.cmd' : 'chrome')));
  } finally {
    const cleanup = runtime.close('test');
    assert.equal(cleanup.cleaned, true);
    assert.equal(existsSync(runtime.scopeDir), false);
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7396 rejects missing roots and does not duplicate the preload option', () => {
  assert.throws(() => resolveAgentBrowserScope({ executionRoot: '', queueRowId: 1 }), /execution root/);
  const preload = join(REPO_ROOT, 'src', 'agent-browser-preload.cjs');
  const once = appendNodePreloadOption('', preload);
  assert.equal(appendNodePreloadOption(once, preload), once);
});

test('#7396 preload rewrites profiles, forces headless, reuses concurrent slots, and records failures', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit browser preload '));
  const runtime = prepareAgentBrowserRuntime({ executionRoot: root, queueRowId: 7396, preloadPath: LOCAL_BROWSER_PRELOAD, inheritedNodeOptions: '' });
  const driver = join(root, 'driver.cjs');
  writeFileSync(driver, `
const cp = require('node:child_process');
const path = require('node:path');
const first = cp.spawnSync(process.execPath, [
  '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--',
  '--user-data-dir', 'relative-profile', '--headed'
], { encoding: 'utf8' });
const missing = path.join(process.cwd(), 'missing-browser', path.basename(process.execPath));
const second = cp.spawnSync(missing, ['--user-data-dir=also-relative'], { encoding: 'utf8' });
const third = cp.spawnSync(process.execPath, ['-e', 'process.exit(0)', '--'], { encoding: 'utf8' });
const fourth = cp.spawnSync(process.execPath, ['-e', 'process.exit(0)', '--'], { encoding: 'utf8' });
console.log(JSON.stringify({ firstArgs: JSON.parse(first.stdout.trim()), secondError: second.error && second.error.code, thirdStatus: third.status, fourthStatus: fourth.status }));
`);
  try {
    const result = spawnSync(process.execPath, [driver], {
      cwd: root,
      env: {
        ...process.env,
        ...runtime.env,
        ORBIT_AGENT_BROWSER_EXECUTABLE_NAMES: basename(process.execPath),
      },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
    assert.ok(payload.firstArgs.includes('--headless=new'));
    assert.ok(payload.firstArgs.includes('--noerrdialogs'));
    assert.ok(payload.firstArgs.includes('--disable-crash-reporter'));
    assert.equal(payload.firstArgs.includes('--headed'), false);
    assert.equal(payload.firstArgs.includes('relative-profile'), false);
    const profileArg = payload.firstArgs.find(arg => arg.startsWith('--user-data-dir='));
    assert.ok(profileArg, 'guard supplies a user-data-dir');
    assert.equal(isAbsolute(profileArg.slice('--user-data-dir='.length)), true);
    assert.match(profileArg, /q7396-browser[\\/]profiles[\\/]slot-1/);
    assert.equal(payload.secondError, 'ENOENT');
    assert.equal(payload.thirdStatus, 0);
    assert.equal(payload.fourthStatus, 0);

    const events = readFileSync(runtime.eventFile, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(events.filter(event => event.state === 'launching').map(event => event.attempt), [1, 2, 3, 4]);
    assert.ok(events.some(event => event.state === 'failed' && event.attempt === 2));
    assert.equal(events.some(event => event.state === 'blocked'), false);
    assert.equal(existsSync(runtime.profileDirs[0]), false, 'used slot profile is removed after success and failure');
    assert.equal(existsSync(runtime.profileDirs[1]), true, 'unused concurrent slot stays pre-created');
  } finally {
    const cleanup = runtime.close('test');
    assert.equal(cleanup.cleaned, true);
    assert.equal(existsSync(runtime.scopeDir), false);
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7396 sanctioned helper uses the same guard for ESM child-process imports', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit browser helper '));
  const runtime = prepareAgentBrowserRuntime({ executionRoot: root, queueRowId: 7397, preloadPath: LOCAL_BROWSER_PRELOAD, inheritedNodeOptions: '' });
  try {
    const result = spawnSync(process.execPath, [
      runtime.env.ORBIT_AGENT_BROWSER_HELPER,
      '--',
      process.execPath,
      '-e',
      'console.log(JSON.stringify(process.argv.slice(1)))',
      '--',
      '--headed',
    ], {
      cwd: root,
      env: {
        ...process.env,
        ...runtime.env,
        ORBIT_AGENT_BROWSER_EXECUTABLE_NAMES: basename(process.execPath),
      },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const args = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
    assert.ok(args.includes('--headless=new'));
    assert.ok(args.some(arg => arg.startsWith('--user-data-dir=') && isAbsolute(arg.slice(16))));
    assert.equal(args.includes('--headed'), false);
  } finally {
    assert.equal(runtime.close('test').cleaned, true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7396 browser event metadata is bounded and only preserves absolute profiles', () => {
  const metadata = browserAutomationMetadataFromEvent({
    state: 'failed', attempt: 2, maxAttempts: 2, message: 'x'.repeat(800), profileDir: 'relative',
  });
  assert.equal(metadata.state, 'failed');
  assert.equal(metadata.message.length, 500);
  assert.equal(metadata.profileDir, null);
});

test('#7396 queue cards expose managed browser progress and failure copy', () => {
  const dashboard = readFileSync(join(REPO_ROOT, 'src', 'dashboard.html'), 'utf8');
  assert.match(dashboard, /function _pdQueueBrowserAutomationHtml/);
  assert.match(dashboard, /data-agent-browser-status/);
  assert.match(dashboard, /Browser retry limit reached/);
  assert.match(dashboard, /Headless browser launch failed/);
  assert.match(dashboard, /browserAutomationHtml/);
  assert.match(dashboard, /const browserAutomation = _pdQueueBrowserAutomationHtml/);
});

test('#7396 every queued runner receives the browser runtime before process spawn', () => {
  const source = readFileSync(join(REPO_ROOT, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  const prepareAt = source.indexOf('prepareAgentBrowserRuntime({');
  const processSpawnAt = source.indexOf("_runLaunchStage('process_spawn'", prepareAt);
  assert.ok(prepareAt > 0 && processSpawnAt > prepareAt);
  assert.match(source.slice(prepareAt, processSpawnAt), /_protectedRunEnv = \{ \.\.\._protectedRunEnv, \.\.\._agentBrowserRuntime\.env \}/);
  assert.match(source, /settleObservedProcessExit\(\{ child, settle: \(\) => handleProcessExit[\s\S]{0,300}closeJob: reason => _closeProcessTreeJob/);
});
