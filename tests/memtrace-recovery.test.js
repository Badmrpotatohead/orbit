import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  classifyMemtraceRecoveryState,
  isAllowedRuntimeLockPath,
  isIndexDataPath,
} from '../src/memtrace-recovery.js';

test('healthy Memtrace attaches without recovery targets', () => {
  const state = classifyMemtraceRecoveryState({
    health: { state: 'healthy' },
    portOwner: { pid: 100, processName: 'memtrace.exe', alive: true },
  });

  assert.equal(state.portStatus, 'healthy_memtrace');
  assert.equal(state.recoverable, false);
  assert.equal(state.refusalReason, 'already_healthy');
  assert.deepEqual(state.killedProcessTargets, []);
});

test('non-Memtrace port owner is refused with process details', () => {
  const state = classifyMemtraceRecoveryState({
    health: { state: 'occupied' },
    portOwner: { pid: 200, processName: 'postgres.exe', path: 'C:\\Postgres\\postgres.exe', commandLine: 'postgres --port 3030', alive: true },
  });

  assert.equal(state.portStatus, 'non_memtrace_owner');
  assert.equal(state.recoverable, false);
  assert.equal(state.refusalReason, 'port_owner_not_memtrace');
  assert.equal(state.processDetails.owner.pid, 200);
  assert.match(state.processDetails.owner.commandLine, /postgres/);
});

test('stale port owner plus known Memtrace children targets only children', () => {
  const state = classifyMemtraceRecoveryState({
    health: { state: 'occupied' },
    portOwner: { pid: 300, processName: null, stale: true, alive: false },
    knownChildren: [
      { pid: 301, processName: 'memcore-server.exe' },
      { pid: 302, processName: 'node.exe' },
      { pid: 303, processName: 'memcortex-daemon.exe' },
    ],
  });

  assert.equal(state.portStatus, 'stale_owner');
  assert.equal(state.recoverable, true);
  assert.deepEqual(state.killedProcessTargets.map(p => p.pid), [301, 303]);
});

test('known Memtrace port owners are recoverable', () => {
  for (const processName of ['memtrace.exe', 'memcore-server.exe', 'memcortex-daemon.exe']) {
    const state = classifyMemtraceRecoveryState({
      health: { state: 'occupied' },
      portOwner: { pid: 400, processName, alive: true },
    });

    assert.equal(state.recoverable, true, processName);
    assert.equal(state.killedProcessTargets[0].pid, 400);
  }
});

test('index data paths are excluded from cleanup', () => {
  assert.equal(isIndexDataPath('C:\\Sivants Projects\\.memdb\\graph.db'), true);
  assert.equal(isIndexDataPath('C:\\Users\\orbit-user\\.memtrace\\cortex-store\\store.db'), true);
  assert.equal(isIndexDataPath('C:\\Sivants Projects\\.memdb\\daemon.pid'), false);
});

test('runtime lock files are allowed cleanup targets', () => {
  // isAllowedRuntimeLockPath resolves both the candidate path and the allowed
  // list with node:path's platform-native join/resolve. A hardcoded
  // "C:\Users\..." literal is only actually absolute under win32 path rules;
  // under POSIX rules it is a relative string, so on macOS/Linux resolve()
  // would silently prefix it with cwd and every comparison below would miss.
  // Building both sides with `join` on a platform-appropriate home directory
  // keeps this test meaningful on every host.
  const homeDir = process.platform === 'win32' ? 'C:\\Users\\orbit-user' : '/Users/orbit-user';
  const projectRoot = process.platform === 'win32' ? 'C:\\Sivants Projects\\Orbit' : '/Sivants Projects/Orbit';
  const opts = {
    homeDir,
    orbitTmpDir: join(homeDir, '.orbit', 'tmp'),
    projectRoot,
  };

  assert.equal(isAllowedRuntimeLockPath(join(homeDir, '.memtrace', 'memtrace.pid'), opts), true);
  assert.equal(isAllowedRuntimeLockPath(join(homeDir, '.memtrace', 'runtime.json'), opts), true);
  assert.equal(isAllowedRuntimeLockPath(join(opts.orbitTmpDir, 'memtrace-daemon-state.json'), opts), true);
  assert.equal(isAllowedRuntimeLockPath(join(projectRoot, '.memdb', 'daemon.pid'), opts), true);
  assert.equal(isAllowedRuntimeLockPath(join(projectRoot, '.memdb', 'graph.db'), opts), false);
});

test('ghost port state (health free but known child processes active) is recoverable', () => {
  const state = classifyMemtraceRecoveryState({
    health: { state: 'free' },
    portOwner: { portFree: true },
    knownChildren: [
      { pid: 501, processName: 'memcore-server.exe' },
    ],
  });

  assert.equal(state.portStatus, 'stale_owner');
  assert.equal(state.recoverable, true);
  assert.equal(state.refusalReason, null);
  assert.deepEqual(state.killedProcessTargets.map(p => p.pid), [501]);
});

