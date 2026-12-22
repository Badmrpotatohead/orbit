// ============================================================================
// Orbit — a slow OS start-identity probe must not refuse a live launch
// (board #21, defect 1; retry retired by #6802)
// ----------------------------------------------------------------------------
// #6475b made launch registration fail closed: a run may only register against
// proof that this pid is the process Orbit just created. That rule is correct
// and this suite still pins it (case 2).
//
// WHY THE RETRY IS GONE (2026-08-29, #6802 — written deliberately rather than
// leaving a test asserting dead behaviour):
//
// The original defect was that the probe got exactly ONE chance, and a cold
// Windows inspector costs ~1.5s, so a single miss refused launches whose child
// was demonstrably alive. #6523 answered that by asking the same slow, remote,
// single-threaded inspector four times. That was supervision of a component,
// not a fix: the inspector serves one request at a time at ~600ms and a single
// 5s request timeout tears down its whole helper generation, rejecting every
// request in flight with it. Four attempts against that made refusal slower,
// not rarer — and on 2026-08-29 it refused every launch across six projects
// while the agents were already doing real work.
//
// #6802 removed the need instead of adding another attempt. Orbit holds the OS
// child handle from its own spawn; while that handle is open the OS cannot
// recycle the pid, so "is this still my process?" is answerable locally and with
// certainty. Registration now commits on pid + live handle + run token and the
// inspector is not on the launch path at all, so there is nothing left to
// retry. The remaining inspector call is a SINGLE probe for callers that do not
// hold a handle, and refusing on it is correct: without a handle and without an
// identity there is no proof.
//
// The retry assertions from #6523 were therefore deleted, not adjusted — they
// asserted a loop the code no longer contains and no longer needs. What they
// were protecting (a live child must not be refused) is now covered by
// tests/handle-proof-registration-6802.test.mjs, which proves the live child
// registers with ZERO inspector calls.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/verified-ownership-identity-retry-6523.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import test from 'node:test';

import { registerVerifiedRunnerProcess } from '../src/verified-process-runtime.js';

const IDENTITY = '4242:2026-08-20T14:31:44.107Z';

/** A db whose every statement throws; attachProcessIdentity turns that into a
 *  benign { ok:false, reason }, which keeps this suite on the probe logic and
 *  off the ownership schema. */
const throwingDb = {
  prepare() { throw new Error('schema-not-under-test'); },
};

function preparedIntent() {
  return {
    ok: true,
    registered: false,
    // No runToken: this launch holds no child handle, so it must fall through
    // to the inspector exactly as a non-spawning caller does.
    identity: { queueRowId: 1 },
    intentToken: 'intent-token',
    lease: { absoluteDeadline: '2026-08-20T15:00:00.000Z' },
  };
}

function recordingProbe(results) {
  const calls = [];
  const probe = async (pid, options = {}) => {
    calls.push({ pid, forceRefresh: options.forceRefresh === true });
    return results[calls.length - 1] ?? null;
  };
  probe.calls = calls;
  return probe;
}

test('a caller with no handle asks the inspector exactly once', async () => {
  const probe = recordingProbe([IDENTITY]);
  const result = await registerVerifiedRunnerProcess(throwingDb, preparedIntent(), {
    pid: 4242,
    isPidAlive: () => true,
    inspectIdentity: probe,
  });

  assert.equal(probe.calls.length, 1, 'no retry loop: asking the same wedged inspector again is not evidence');
  assert.notEqual(
    result.reason, 'process-start-identity-unavailable',
    'the identity WAS obtained; refusing here would be the defect',
  );
  assert.deepEqual(probe.calls.map(call => call.pid), [4242]);
});

test('a pid that is already gone is refused, and the refusal says so', async () => {
  const probe = recordingProbe([null]);
  const result = await registerVerifiedRunnerProcess(throwingDb, preparedIntent(), {
    pid: 4242,
    isPidAlive: () => false,
    inspectIdentity: probe,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'process-start-identity-unavailable');
  assert.match(
    String(result.detail), /^pid-exited-during-probe:/,
    'a process that was already gone and a slow inspector must stay distinguishable in the operator log',
  );
  assert.equal(probe.calls.length, 1);
});

test('a live pid whose identity never arrives is still refused — fail-closed is preserved', async () => {
  const probe = recordingProbe([]);
  const result = await registerVerifiedRunnerProcess(throwingDb, preparedIntent(), {
    pid: 4242,
    isPidAlive: () => true,
    inspectIdentity: probe,
  });

  assert.equal(result.ok, false);
  assert.equal(
    result.reason, 'process-start-identity-unavailable',
    '#6475b: no proof means no registration, however alive the child looks. '
    + 'An identity is never fabricated, defaulted, or inferred.',
  );
  assert.equal(probe.calls.length, 1);
});

test('the probe is never called for an invalid pid', async () => {
  const probe = recordingProbe([IDENTITY]);
  const result = await registerVerifiedRunnerProcess(throwingDb, preparedIntent(), {
    pid: 0,
    isPidAlive: () => true,
    inspectIdentity: probe,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'positive-process-pid-required');
  assert.equal(probe.calls.length, 0);
});
