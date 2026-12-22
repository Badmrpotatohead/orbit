// #7227 — process death proof must match the agent's own pid, not the PTY/job
// wrapper Orbit spawned it inside. Canary evidence (2026-09-06, q11699-q11716)
// showed the sweep logging `[sweep] qNNNN: exact process death is unproven
// (active-entry-identity-mismatch) — preserving running ownership` on ~20s
// intervals for the entire life of a row after its agent exited normally,
// because `planStalledRunDetectorOwnership` required the wrapper's own live
// pid (`entry._child.pid`) to also equal the broker-granted owner pid
// (`row.owner_pid`) — a requirement that a job-wrapper run can never satisfy,
// since the wrapper and the granted owner are different OS processes by
// design. Slot return then had to wait on the much later forced-removal
// backstop (90-180s) instead of the first sweep after exit (this settled in
// 7s on the one row proven dead through a different route, q11705).
//
// These tests pin the fix at `planStalledRunDetectorOwnership` /
// `classifyStalledRunLiveness`: identity is proven from `entry.pid` (the
// value this same registration wrote into `prompts.owner_pid`), independent
// of whatever `entry._child.pid` happens to read live. Every other fail-closed
// protection (wrong session, replaced entry, differing launch attempt, a
// still-alive owner) must remain intact.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyStalledRunLiveness,
  planStalledRunDetectorOwnership,
} from '../src/stalled-run-detector-ownership.js';

function fixture() {
  // The wrapper pid (72132) intentionally differs from the granted owner pid
  // (72308) on every fixture here — that split is the normal, expected shape
  // of a job-wrapper run, not a corruption case.
  const child = { pid: 72_132 };
  const entry = {
    queueRowId: 11_702,
    project: 'orbit',
    sessionId: 'canary-a--q11702',
    launchAttemptId: 'attempt-1',
    pid: 72_308,
    startTime: 20_000,
    exitCode: null,
    _child: child,
  };
  const row = {
    id: 11_702,
    project: 'orbit',
    status: 'running',
    verdict: null,
    cancelled_by_user: 0,
    owner_pid: 72_308,
    owner_session_id: 'canary-a--q11702',
    launch_attempt_id: 'attempt-1',
    state_entered_at: 20_100,
    metadata: JSON.stringify({ launchAcceptedAt: new Date(20_100).toISOString() }),
  };
  const processRow = {
    id: 909,
    queue_row_id: 11_702,
    project: 'orbit',
    session_id: 'canary-a--q11702',
    pid: 72_308,
    os_start_identity: '72308:current',
    started_at_ms: 20_000,
    exited_at: null,
    exit_code: null,
    exit_signal: null,
  };
  return {
    row,
    entry,
    activeEntry: entry,
    child,
    processRows: [processRow],
    processRow,
    sessionId: 'canary-a--q11702',
  };
}

function plan(value, patch = {}) {
  return planStalledRunDetectorOwnership({ ...value, ...patch });
}

// (a) normal exit with the granted pid dead -> first sweep proves death.
test('(a) granted-pid agent exited normally: identity resolves and a durable exit record proves death on the first check', () => {
  const value = fixture();
  // Orbit's own exit observation records the durable exit before the sweep
  // ever looks — no polling window, no retry needed.
  value.processRow.exited_at = '2026-09-06 12:56:56.000';
  value.processRow.exit_code = 0;

  const ownership = plan(value);
  assert.equal(ownership.ok, true, 'identity must resolve on the very first attempt');
  assert.equal(ownership.reason, undefined);

  const liveness = classifyStalledRunLiveness({ ownership, processComparison: null });
  assert.equal(liveness.verdict, 'dead');
  assert.equal(liveness.reason, 'durable-exit-record');
});

// (b) wrapper alive but agent dead -> death proven; the wrapper is not the owner.
test('(b) wrapper still alive but the granted agent pid is dead: ownership resolves and the exact probe proves death', () => {
  const value = fixture();
  // The wrapper (job holder) is still running -- entry._child.pid stays live
  // and unrelated to the granted owner. No durable exit record yet either;
  // this is exactly what an exact-identity probe result covers.
  const ownership = plan(value);
  assert.equal(ownership.ok, true, 'a live wrapper must not block identity resolution');
  assert.equal(ownership.request.ownerPid, 72_308);

  const liveness = classifyStalledRunLiveness({
    ownership,
    processComparison: { verdict: 'ended', reason: 'exact-pid-identity-ended' },
  });
  assert.equal(liveness.verdict, 'dead');
});

// (c) agent alive -> still unproven / fail closed (must not flip to dead).
test('(c) the granted agent pid is still alive: liveness stays alive, never dead', () => {
  const value = fixture();
  const ownership = plan(value);
  assert.equal(ownership.ok, true);

  const liveness = classifyStalledRunLiveness({
    ownership,
    processComparison: { verdict: 'alive', signal: 'pid-identity' },
  });
  assert.equal(liveness.verdict, 'alive');
});

// (c-alt) genuinely unproven identity remains fail-closed as 'unknown', never 'dead'.
test('(c) an unresolved exact probe stays unknown, not dead', () => {
  const value = fixture();
  const ownership = plan(value);
  assert.equal(ownership.ok, true);

  const liveness = classifyStalledRunLiveness({
    ownership,
    processComparison: { verdict: 'unknown', reason: 'probe-timeout' },
  });
  assert.equal(liveness.verdict, 'unknown');
  assert.equal(liveness.reason, 'probe-timeout');
});

// (d) entry replaced by a newer attempt -> fail closed exactly as before.
test('(d) an entry replaced by a newer launch attempt still fails closed', () => {
  const value = fixture();
  value.activeEntry = { ...value.entry }; // a different object identity: "replaced"
  const ownership = plan(value);
  assert.equal(ownership.ok, false);
  assert.equal(ownership.reason, 'active-entry-replaced');

  const differentAttempt = fixture();
  differentAttempt.entry.launchAttemptId = 'attempt-0-stale';
  const staleOwnership = plan(differentAttempt);
  assert.equal(staleOwnership.ok, false);
  assert.equal(staleOwnership.reason, 'active-entry-identity-mismatch');
});

// Every other fail-closed protection must remain intact alongside the fix.
test('wrong session and a still-differing owner pid remain fail-closed', () => {
  const wrongSession = fixture();
  wrongSession.sessionId = 'someone-else--q1';
  assert.equal(plan(wrongSession).ok, false);

  const wrongOwner = fixture();
  wrongOwner.entry.pid = 1; // the entry's own recorded pid no longer matches row.owner_pid
  assert.equal(plan(wrongOwner).ok, false);
  assert.equal(plan(wrongOwner).reason, 'active-entry-identity-mismatch');
});

// The wrapper's live pid drifting further (e.g. the job reassigns descendants)
// must never re-introduce the mismatch.
test('a wrapper pid that keeps drifting never blocks the granted-identity match', () => {
  const value = fixture();
  value.child.pid = 1;
  assert.equal(plan(value).ok, true);
  value.child.pid = 999_999;
  assert.equal(plan(value).ok, true);
  value.child = null; // wrapper reference gone entirely (e.g. already reaped)
  value.entry._child = null;
  assert.equal(plan(value).ok, true);
});

// (e) exit-path observation alone satisfies the proof: the normal-exit
// finalizer records the durable exit synchronously (before any sweep runs),
// and that alone is sufficient for classifyStalledRunLiveness to call it dead
// without a live-process probe or the sweep's involvement.
test('(e) the exit-path observation alone (no probe, no sweep) proves death', () => {
  const value = fixture();
  value.processRow.exited_at = '2026-09-06 12:56:56.000';
  value.processRow.exit_signal = null;
  value.processRow.exit_code = 0;

  const ownership = plan(value);
  assert.equal(ownership.ok, true);

  // processComparison is intentionally omitted/null: the exit-path finalizer
  // never needs to run (or wait for) an exact-identity probe once Orbit's own
  // exit observation has already recorded the durable exit.
  const liveness = classifyStalledRunLiveness({ ownership, processComparison: null });
  assert.equal(liveness.verdict, 'dead');
  assert.equal(liveness.reason, 'durable-exit-record');
  assert.equal(liveness.request.ownerPid, 72_308);
});
