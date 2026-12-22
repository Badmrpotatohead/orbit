import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  PROCESS_IDENTITY_RESULTS,
  _resetProcessIdentityCacheForTests,
  compareNormalizedProcessIdentities,
  registerLiveProcessHandle,
  unregisterLiveProcessHandle,
  verifyProcessIdentity,
} from '../src/process-identity-authority.js';

const UNKNOWN = PROCESS_IDENTITY_RESULTS.UNKNOWN;

test.beforeEach(() => _resetProcessIdentityCacheForTests());

test('probe timeout, non-zero exit, empty output, access denial, and helper failure are unknown', async () => {
  for (const probe of [
    { ok: false, reason: 'timeout' },
    { ok: false, reason: 'non-zero-exit', detail: 'denied' },
    { ok: false, reason: 'empty-output' },
    { ok: false, reason: 'access-denied' },
    { ok: false, reason: 'helper-failure' },
  ]) {
    assert.equal(await verifyProcessIdentity({
      pid: 4401,
      expectedStartedAt: '4401:777',
      killImpl: () => {},
      inspectImpl: async () => probe,
    }), UNKNOWN, probe.reason);
  }
});

function windowsProbe({ stdout = '', stderr = '', status = 0, close = true } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr.setEncoding = () => {};
  child.kill = () => {};
  if (close) queueMicrotask(() => {
    if (stdout) child.stdout.emit('data', stdout);
    if (stderr) child.stderr.emit('data', stderr);
    child.emit('close', status);
  });
  return child;
}

test('the real Windows probe maps timeout, non-zero exit, and empty output to unknown', async () => {
  for (const [label, spawnImpl, timeoutMs] of [
    ['empty', () => windowsProbe(), 50],
    ['non-zero', () => windowsProbe({ stderr: 'Access denied', status: 1 }), 50],
    ['timeout', () => windowsProbe({ close: false }), 1],
  ]) {
    assert.equal(await verifyProcessIdentity({
      pid: 4410,
      expectedStartedAt: '4410:777',
      platform: 'win32',
      timeoutMs,
      killImpl: () => {},
      spawnImpl,
    }), UNKNOWN, label);
  }
});

test('ESRCH proves dead while EPERM is never identity proof', async () => {
  const absent = new Error('missing');
  absent.code = 'ESRCH';
  assert.equal(await verifyProcessIdentity({
    pid: 4402,
    expectedStartedAt: '4402:777',
    killImpl: () => { throw absent; },
    inspectImpl: async () => { throw new Error('must not inspect an absent pid'); },
  }), PROCESS_IDENTITY_RESULTS.DEAD);

  const denied = new Error('denied');
  denied.code = 'EPERM';
  assert.equal(await verifyProcessIdentity({
    pid: 4402,
    expectedStartedAt: '4402:777',
    killImpl: () => { throw denied; },
    inspectImpl: async () => ({ ok: false, reason: 'access-denied' }),
  }), UNKNOWN);
  assert.equal(await verifyProcessIdentity({
    pid: 4402,
    expectedStartedAt: '4402:777',
    killImpl: () => { throw denied; },
    inspectImpl: async () => ({ ok: true, startedAt: '777' }),
  }), PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
  'the durable inspector, not EPERM, supplies the identity proof');
});

test('a differing normalized start time proves pid reuse', async () => {
  assert.equal(await verifyProcessIdentity({
    pid: 4403,
    expectedStartedAt: '4403:777',
    killImpl: () => {},
    inspectImpl: async () => ({ ok: true, startedAt: '778' }),
  }), PROCESS_IDENTITY_RESULTS.PID_REUSED);
});

test('legacy persisted identities normalize without rewriting stored values', () => {
  assert.equal(
    compareNormalizedProcessIdentities('4404:777', '4404:777', 4404),
    PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
  );
  assert.equal(
    compareNormalizedProcessIdentities(
      '4404:2026-08-06T12:34:56.12Z',
      '4404:2026-08-06T12:34:56.120Z',
      4404,
    ),
    PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
  );
  assert.equal(
    compareNormalizedProcessIdentities('777', '4404:777', 4404),
    PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    'the typed expectedStartedAt field also accepts an unwrapped start marker',
  );
});

test('current-boot child registration is first tier but missing registry evidence falls back to OS', async () => {
  const child = { exitCode: null, signalCode: null, killed: false };
  registerLiveProcessHandle({ pid: 4405, registrationToken: 'run-a', child });
  let inspected = 0;
  assert.equal(await verifyProcessIdentity({
    pid: 4405,
    expectedStartedAt: '4405:777',
    expectedRegistrationToken: 'run-a',
    killImpl: () => {},
    inspectImpl: async () => { inspected += 1; return { ok: false, reason: 'helper-failure' }; },
  }), PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS);
  assert.equal(inspected, 0);

  unregisterLiveProcessHandle({ pid: 4405, registrationToken: 'run-a' });
  assert.equal(await verifyProcessIdentity({
    pid: 4405,
    expectedStartedAt: '4405:777',
    expectedRegistrationToken: 'run-a',
    killImpl: () => {},
    inspectImpl: async () => { inspected += 1; return { ok: true, startedAt: '777' }; },
  }), PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS);
  assert.equal(inspected, 1, 'a restart-empty registry must fall through to durable inspection');
});

test('platform dispatch loads only the selected inspector', async () => {
  let windowsLoads = 0;
  let posixLoads = 0;
  const options = {
    pid: 4406,
    expectedStartedAt: '4406:777',
    killImpl: () => {},
    windowsModuleLoader: async () => {
      windowsLoads += 1;
      return { inspectWindowsProcessStart: async () => ({ ok: true, startedAt: '777' }) };
    },
    posixModuleLoader: async () => {
      posixLoads += 1;
      return { inspectPosixProcessStart: async () => ({ ok: true, startedAt: '777' }) };
    },
  };
  assert.equal(await verifyProcessIdentity({ ...options, platform: 'win32' }), PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS);
  assert.deepEqual({ windowsLoads, posixLoads }, { windowsLoads: 1, posixLoads: 0 });
  assert.equal(await verifyProcessIdentity({ ...options, pid: 4407, expectedStartedAt: '4407:777', platform: 'linux' }), PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS);
  assert.deepEqual({ windowsLoads, posixLoads }, { windowsLoads: 1, posixLoads: 1 });
});
