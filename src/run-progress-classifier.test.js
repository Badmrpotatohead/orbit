import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyLongestRunningDescendant,
  LONG_RUNNING_COMMAND_THRESHOLD_MS,
  AGENT_AND_WRAPPER_EXECUTABLES,
} from './run-progress-classifier.js';

test('classifyLongestRunningDescendant selects the oldest descendant command and excludes root PIDs and wrappers', () => {
  const now = 1726588800000; // Fixed timestamp
  const rootPid = 1000;

  const processes = [
    { pid: 1000, name: 'claude.exe', startedAt: new Date(now - 30 * 60 * 1000).toISOString(), cpuSeconds: 10 },
    { pid: 1001, name: 'conhost.exe', startedAt: new Date(now - 29 * 60 * 1000).toISOString(), cpuSeconds: 1 },
    { pid: 1002, name: 'pwsh.exe', startedAt: new Date(now - 28 * 60 * 1000).toISOString(), cpuSeconds: 2 },
    { pid: 1003, name: 'node.exe', commandLine: 'node scripts/test.js', startedAt: new Date(now - 20 * 60 * 1000).toISOString(), cpuSeconds: 50 },
    { pid: 1004, name: 'git.exe', commandLine: 'git status', startedAt: new Date(now - 5 * 60 * 1000).toISOString(), cpuSeconds: 2 },
  ];

  const result = classifyLongestRunningDescendant({
    processes,
    rootPids: [rootPid],
    now,
  });

  assert.ok(result, 'Expected a classification result');
  assert.equal(result.pid, 1003);
  assert.equal(result.name, 'node.exe');
  assert.equal(result.command, 'node scripts/test.js');
  assert.equal(result.elapsedSeconds, 20 * 60);
  assert.equal(result.pastThreshold, true); // 20m > 15m default threshold
});

test('classifyLongestRunningDescendant correctly computes idle vs busy cpuState', () => {
  const now = 1726588800000;
  const startedAt = new Date(now - 10 * 60 * 1000).toISOString(); // 10 mins (600s)

  // Test idle process (no delta, low cpu)
  const idleObs = {
    complete: true,
    before: {
      processes: [{ pid: 2001, name: 'python.exe', commandLine: 'python server.py', startedAt, cpuSeconds: 1.0 }],
    },
    after: {
      processes: [{ pid: 2001, name: 'python.exe', commandLine: 'python server.py', startedAt, cpuSeconds: 1.01 }],
    },
  };

  const idleResult = classifyLongestRunningDescendant({
    observation: idleObs,
    rootPids: [999],
    now,
  });

  assert.ok(idleResult);
  assert.equal(idleResult.pid, 2001);
  assert.equal(idleResult.isBusy, false);
  assert.equal(idleResult.cpuState, 'idle');
  assert.equal(idleResult.pastThreshold, false); // 10m < 15m

  // Test busy process (active delta between before and after)
  const busyObs = {
    complete: true,
    before: {
      processes: [{ pid: 2002, name: 'cargo.exe', commandLine: 'cargo build --release', startedAt, cpuSeconds: 10.0 }],
    },
    after: {
      processes: [{ pid: 2002, name: 'cargo.exe', commandLine: 'cargo build --release', startedAt, cpuSeconds: 12.5 }],
    },
  };

  const busyResult = classifyLongestRunningDescendant({
    observation: busyObs,
    rootPids: [999],
    now,
  });

  assert.ok(busyResult);
  assert.equal(busyResult.pid, 2002);
  assert.equal(busyResult.isBusy, true);
  assert.match(busyResult.cpuState, /^busy/);
});

test('classifyLongestRunningDescendant returns null when only root or wrapper processes are present', () => {
  const now = 1726588800000;
  const processes = [
    { pid: 100, name: 'claude.exe', startedAt: new Date(now - 10000).toISOString() },
    { pid: 101, name: 'pwsh.exe', startedAt: new Date(now - 9000).toISOString() },
    { pid: 102, name: 'conhost.exe', startedAt: new Date(now - 8000).toISOString() },
  ];

  const result = classifyLongestRunningDescendant({
    processes,
    rootPids: [100],
    now,
  });

  assert.equal(result, null);
});
