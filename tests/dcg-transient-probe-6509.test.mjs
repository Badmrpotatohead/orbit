// tests/dcg-transient-probe-6509.test.mjs
// One transient guard probe must not destroy a queue row.
//
// q10727 / #6504 (2026-08-17) settled `guard_dead` with work never started,
// after a single probe reported `reason: "dcg health check failed: invalid
// version output"`. The binary was fine: `dcg.exe --version` exited 0 and
// printed a semver by hand, before and after, with DCG_NO_COLOR=1. The old
// reason string could not distinguish empty output from an error with an empty
// message, and a single probe was treated as authority.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DESTRUCTIVE_GUARD_STATUS,
  checkDestructiveGuardHealth,
  checkDestructiveGuardHealthAsync,
  preflightDestructiveGuard,
  preflightDestructiveGuardAsync,
} from '../src/destructive-command-guard.js';

// Distinct binary names keep the last-known-good cache from leaking between tests.
let uid = 0;
const uniqueBinary = (label) => `dcg-${label}-${++uid}.exe`;

const REAL_VERSION_OUTPUT = `dcg 1.4.2\n${'diagnostic banner '.repeat(20)}`;

function syncResult({ status = 0, stdout = '', stderr = '', error = null, signal = null } = {}) {
  return { status, stdout, stderr, error, signal };
}

// execFile-shaped stub: (binary, args, options, callback).
function asyncStub(sequence) {
  const calls = [];
  const impl = (binary, args, options, cb) => {
    calls.push({ binary, args, options });
    const next = sequence[Math.min(calls.length - 1, sequence.length - 1)];
    setImmediate(() => next(cb));
  };
  impl.calls = calls;
  return impl;
}

const asyncHealthy = (cb) => cb(null, REAL_VERSION_OUTPUT, '');
const asyncNonZero = (cb) => cb(Object.assign(new Error('Command failed'), { code: 3 }), '', 'boom');
const asyncEmpty = (cb) => cb(null, '', '');
const asyncSpawnError = (cb) => cb(Object.assign(new Error(''), { name: 'Error', code: 'EBUSY' }), '', '');
const asyncTimeout = (cb) => cb(Object.assign(new Error('spawn ETIMEDOUT'), { killed: true, signal: 'SIGTERM' }), '', '');
const asyncMissing = (cb) => cb(Object.assign(new Error('spawn dcg ENOENT'), { code: 'ENOENT' }), '', '');

test('failure reason distinguishes non-zero exit, empty output, spawn error, and timeout', async () => {
  const cases = [
    ['non-zero-exit', asyncNonZero, { exitCode: 3, stdoutEmpty: true, stderrEmpty: false }],
    ['empty-output', asyncEmpty, { exitCode: 0, stdoutEmpty: true, stderrEmpty: true, errorName: null }],
    ['spawn-error', asyncSpawnError, { errorCode: 'EBUSY', errorName: 'Error' }],
    ['timeout', asyncTimeout, { timedOut: true, signal: 'SIGTERM' }],
    ['binary-missing', asyncMissing, { errorCode: 'ENOENT' }],
  ];
  const seen = new Set();
  for (const [kind, behaviour, expected] of cases) {
    const binary = uniqueBinary(kind);
    const health = await checkDestructiveGuardHealthAsync({
      binary, execFileImpl: asyncStub([behaviour]),
    });
    assert.equal(health.ok, false, `${kind} must fail`);
    assert.equal(health.diagnostics.failureKind, kind);
    for (const [field, value] of Object.entries(expected)) {
      assert.equal(health.diagnostics[field], value, `${kind}.${field}`);
    }
    assert.equal(typeof health.diagnostics.elapsedMs, 'number');
    assert.match(health.reason, new RegExp(`\\(${kind}\\)`));
    // The whole point: no two causes collapse to the same reason.
    assert.equal(seen.has(health.reason), false, `${kind} reason must be distinguishable`);
    seen.add(health.reason);
  }
  // The specific ambiguity that hid the bug: an error with an EMPTY message is
  // no longer reported the same way as empty output.
  assert.notEqual(
    (await checkDestructiveGuardHealthAsync({ binary: uniqueBinary('e1'), execFileImpl: asyncStub([asyncSpawnError]) })).reason,
    (await checkDestructiveGuardHealthAsync({ binary: uniqueBinary('e2'), execFileImpl: asyncStub([asyncEmpty]) })).reason,
  );
});

test('a healthy binary passes under concurrency', async () => {
  const binary = uniqueBinary('concurrent');
  const impl = asyncStub([asyncHealthy]);
  const results = await Promise.all(Array.from({ length: 12 }, () => checkDestructiveGuardHealthAsync({
    binary, execFileImpl: impl,
  })));
  assert.equal(results.every(r => r.ok === true), true);
  assert.equal(results.every(r => r.version === '1.4.2'), true);
  assert.equal(results.every(r => r.degraded !== true), true);
  assert.equal(impl.calls.length, 12, 'every caller must get a real probe');
  assert.equal(impl.calls.every(c => c.options.env.DCG_NO_COLOR === '1'), true);
});

test('a single transient failure is retried and does not refuse a launch', async () => {
  const binary = uniqueBinary('retry');
  const impl = asyncStub([asyncEmpty, asyncHealthy]);
  const preflight = await preflightDestructiveGuardAsync({
    complexity: 'high',
    runner: 'grok',
    healthOptions: { binary, execFileImpl: impl },
  });
  assert.equal(impl.calls.length, 2, 'the first probe must be retried');
  assert.equal(preflight.allowed, true);
  assert.equal(preflight.health, 'active');
  assert.equal(preflight.version, '1.4.2');
});

test('a recent verified-good result outranks a transient failure (q10727 regression)', async () => {
  const binary = uniqueBinary('lastgood');
  // 90 seconds ago the guard answered cleanly.
  let clock = 1_000_000;
  const good = await checkDestructiveGuardHealthAsync({
    binary, execFileImpl: asyncStub([asyncHealthy]), now: () => clock,
  });
  assert.equal(good.ok, true);
  clock += 90_000;

  // Now every attempt fails transiently — exactly the #6504 shape.
  const preflight = await preflightDestructiveGuardAsync({
    complexity: 'high',
    runner: 'grok',
    queueRowId: 10727,
    healthOptions: { binary, execFileImpl: asyncStub([asyncEmpty]), now: () => clock },
  });
  assert.equal(preflight.allowed, true, 'a row must not be destroyed by one transient probe');
  assert.notEqual(preflight.status, DESTRUCTIVE_GUARD_STATUS.DEAD);
  assert.equal(preflight.degraded, true, 'the degradation must still be recorded, not hidden');
  assert.equal(preflight.lastKnownGoodAgeMs, 90_000);
  assert.equal(preflight.probeFailure.failureKind, 'empty-output');
  assert.match(preflight.warning, /verified-good result from 90000ms ago/);
});

test('the freshness window expires — a stale good result no longer stands in', async () => {
  const binary = uniqueBinary('stale');
  let clock = 2_000_000;
  await checkDestructiveGuardHealthAsync({ binary, execFileImpl: asyncStub([asyncHealthy]), now: () => clock });
  clock += 6 * 60_000;
  const preflight = await preflightDestructiveGuardAsync({
    complexity: 'high',
    runner: 'grok',
    healthOptions: { binary, execFileImpl: asyncStub([asyncEmpty]), now: () => clock },
  });
  assert.equal(preflight.allowed, false);
  assert.equal(preflight.status, DESTRUCTIVE_GUARD_STATUS.DEAD);
  assert.match(preflight.warning, /refusing high-tier agent launch/);
});

test('a genuinely missing binary still refuses, even right after a good result', async () => {
  const binary = uniqueBinary('missing');
  let clock = 3_000_000;
  const cold = await preflightDestructiveGuardAsync({
    complexity: 'high',
    runner: 'grok',
    healthOptions: { binary, execFileImpl: asyncStub([asyncMissing]), now: () => clock },
  });
  assert.equal(cold.allowed, false);
  assert.equal(cold.status, DESTRUCTIVE_GUARD_STATUS.DEAD);
  assert.equal(cold.probeFailure.failureKind, 'binary-missing');

  // Prove the freshness window cannot launder an absent binary.
  await checkDestructiveGuardHealthAsync({ binary, execFileImpl: asyncStub([asyncHealthy]), now: () => clock });
  clock += 1_000;
  const deleted = await preflightDestructiveGuardAsync({
    complexity: 'high',
    runner: 'grok',
    healthOptions: { binary, execFileImpl: asyncStub([asyncMissing]), now: () => clock },
  });
  assert.equal(deleted.allowed, false, 'an absent binary is never transient');
  assert.match(deleted.warning, /refusing high-tier agent launch/);
});

test('an absent binary is not retried, but a transient one is', async () => {
  const missing = asyncStub([asyncMissing]);
  await checkDestructiveGuardHealthAsync({ binary: uniqueBinary('noretry'), execFileImpl: missing });
  assert.equal(missing.calls.length, 1, 'ENOENT is conclusive — no retry');

  const transient = asyncStub([asyncNonZero]);
  await checkDestructiveGuardHealthAsync({ binary: uniqueBinary('doretry'), execFileImpl: transient });
  assert.equal(transient.calls.length, 2, 'a transient failure is retried once');
});

test('the synchronous probe reports the same structured diagnostics', () => {
  const binary = uniqueBinary('sync');
  let clock = 4_000_000;
  const good = checkDestructiveGuardHealth({
    binary, spawnSyncImpl: () => syncResult({ status: 0, stdout: REAL_VERSION_OUTPUT }), now: () => clock,
  });
  assert.equal(good.ok, true);
  assert.equal(good.version, '1.4.2');

  clock += 30_000;
  const degraded = preflightDestructiveGuard({
    complexity: 'ludicrous',
    runner: 'codewhale',
    healthOptions: {
      binary,
      spawnSyncImpl: () => syncResult({ status: 1, stdout: '', stderr: 'transient' }),
      now: () => clock,
    },
  });
  assert.equal(degraded.allowed, true);
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.probeFailure.failureKind, 'non-zero-exit');
  assert.equal(degraded.probeFailure.exitCode, 1);

  const dead = preflightDestructiveGuard({
    complexity: 'ludicrous',
    runner: 'codewhale',
    healthOptions: {
      binary: uniqueBinary('sync-cold'),
      spawnSyncImpl: () => syncResult({ status: 1, stdout: '', stderr: 'transient' }),
    },
  });
  assert.equal(dead.allowed, false, 'with no verified-good history the guard still fails closed');
  assert.equal(dead.probeFailure.failureKind, 'non-zero-exit');
});

test('the real dcg output shape parses as healthy (the #6504 binary was fine)', () => {
  // 488 chars of banner containing a semver, exactly what the operator measured.
  const banner = `dcg 1.4.2 ${'x'.repeat(470)}`;
  assert.equal(banner.length >= 480, true);
  const health = checkDestructiveGuardHealth({
    binary: uniqueBinary('realshape'),
    spawnSyncImpl: () => syncResult({ status: 0, stdout: banner }),
  });
  assert.equal(health.ok, true);
  assert.equal(health.version, '1.4.2');
});
