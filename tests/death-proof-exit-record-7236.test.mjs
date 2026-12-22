// #7236 — a recorded exit is death proof; the sweep must not compare a nulled
// pid against the owner.
//
// #7227 removed the requirement that the PTY/job wrapper's own live pid
// (`entry._child.pid`) also equal the broker-granted owner pid. That did not
// fix the symptom: canary evidence (2026-09-06 16:00-16:35 local, on code that
// already includes #7227 commit 34c4d0a4d) still showed 157
// `[sweep] qNNNN: exact process death is unproven (active-entry-identity-mismatch)
// — preserving running ownership` lines and 12 forced-removal worktree
// removals in 35 minutes. The mismatch begins the instant the agent exits:
// every exit handler in src/server.js writes `entry.exitCode = ...;
// entry.pid = null` the moment it observes the exit, and
// `planStalledRunDetectorOwnership` then compared `positiveInteger(entry.pid)`
// (now `null`) against `ownerPid` — a comparison that can never succeed again,
// so a provably-dead owner was stuck behind `active-entry-identity-mismatch`
// until the much later forced-removal backstop instead of settling on the
// first sweep after exit.
//
// The fix: every exit handler that nulls `entry.pid` now first captures the
// identity it just tore down onto `entry.exitedPid` (in the same statement),
// and `planStalledRunDetectorOwnership` resolves the entry's identity as
// `entry.exitedPid ?? entry.pid` rather than `entry.pid` alone. `exitedPid` is
// written only at the moment Orbit itself observed the process exit, so this
// does not weaken the fence — it is still exactly the identity the broker
// granted, captured before `entry.pid` was cleared. Every other fail-closed
// check (session, launch attempt, replaced entry, queue row, project) is
// untouched and still enforced.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyStalledRunLiveness,
  planStalledRunDetectorOwnership,
} from '../src/stalled-run-detector-ownership.js';

function fixture() {
  const child = { pid: 72_132 };
  const entry = {
    queueRowId: 11_736,
    project: 'orbit',
    sessionId: 'canary-b--q11736',
    launchAttemptId: '30339846-attempt',
    pid: 57_832,
    startTime: 20_000,
    exitCode: null,
    _child: child,
  };
  const row = {
    id: 11_736,
    project: 'orbit',
    status: 'running',
    verdict: null,
    cancelled_by_user: 0,
    owner_pid: 57_832,
    owner_session_id: 'canary-b--q11736',
    launch_attempt_id: '30339846-attempt',
    state_entered_at: 20_100,
    metadata: JSON.stringify({ launchAcceptedAt: new Date(20_100).toISOString() }),
  };
  const processRow = {
    id: 4242,
    queue_row_id: 11_736,
    project: 'orbit',
    session_id: 'canary-b--q11736',
    pid: 57_832,
    os_start_identity: '57832:current',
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
    sessionId: 'canary-b--q11736',
  };
}

function plan(value, patch = {}) {
  return planStalledRunDetectorOwnership({ ...value, ...patch });
}

// The exact idiom every touched exit-handler site in src/server.js now uses,
// in the same order the real sites apply it: capture exitedPid, THEN null pid.
// (server.js lines ~34423, 35726-35727, 35881-35882, 35948-35949, 36015-36016,
// 36129-36130, 36223-36224, 36360, 36362, 36488, 36490, 36693, 36695, 36743,
// 36745, 36919, 36921, 37255-37257.)
function applyExitHandlerIdiom(entry) {
  entry.exitCode = entry.exitCode ?? 0;
  entry.exitedPid = entry.exitedPid ?? entry.pid;
  entry.pid = null;
}

// (a) entry registered with pid P, then the normal exit handler runs
// (exitCode set, pid nulled, exitedPid=P) -> planner ok, liveness dead on the
// first sweep (no probe, no polling window).
test('(a) exit handler records exitedPid before nulling pid: ownership resolves and liveness is dead on the first check', () => {
  const value = fixture();
  applyExitHandlerIdiom(value.entry);
  assert.equal(value.entry.pid, null);
  assert.equal(value.entry.exitedPid, 57_832);

  const ownership = plan(value);
  assert.equal(ownership.ok, true, 'a recorded exit must resolve identity on the very first attempt');
  assert.equal(ownership.reason, undefined);
  assert.equal(ownership.request.ownerPid, 57_832);

  // Orbit's own exit observation already recorded the durable exit on the
  // process registry row, so classifyStalledRunLiveness proves death without
  // any live-process probe.
  value.processRow.exited_at = '2026-09-06 16:12:00.000';
  value.processRow.exit_code = 0;
  const ownershipAfterExitRecord = plan(value);
  const liveness = classifyStalledRunLiveness({ ownership: ownershipAfterExitRecord, processComparison: null });
  assert.equal(liveness.verdict, 'dead');
  assert.equal(liveness.reason, 'durable-exit-record');
});

// (b) same, but the exit was recorded by each of the distinct exit-handler
// call shapes touched by #7236: the plain `if (entry) { ...; entry.pid = null; }`
// shape, the pre-existing-exitedPid shape (idempotent second write), and the
// "pid nulled first, exitedPid captured in a preceding statement" shape used
// at the launch-stage-timeout site (server.js ~37255-37257).
test('(b) every distinct exit-handler shape sets exitedPid and proves ownership', () => {
  // Shape 1: `entry.exitCode = N; entry.exitedPid = entry.exitedPid ?? entry.pid; entry.pid = null;`
  // (server.js ~35726, 35881, 35948, 36015, 36129, 36223, 36360, 36488, 36693, 36743, 36919)
  const shape1 = fixture();
  shape1.entry.exitCode = 1;
  shape1.entry.exitedPid = shape1.entry.exitedPid ?? shape1.entry.pid;
  shape1.entry.pid = null;
  assert.equal(plan(shape1).ok, true);
  assert.equal(shape1.entry.exitedPid, 57_832);

  // Shape 2: exitedPid captured BEFORE pid is nulled in a separate preceding
  // statement (server.js ~37255-37257, the launch-stage-timeout site).
  const shape2 = fixture();
  shape2.entry.exitedPid = shape2.entry.exitedPid ?? shape2.entry.pid;
  shape2.entry.pid = null;
  shape2.entry.exitCode = shape2.entry.exitCode ?? -1;
  assert.equal(plan(shape2).ok, true);
  assert.equal(shape2.entry.exitedPid, 57_832);

  // Shape 3: the `?? ` guard makes a second exit-handler pass over the same
  // entry idempotent — exitedPid, once captured, is never clobbered back to
  // null by a later handler that also nulls the (already-null) pid.
  const shape3 = fixture();
  applyExitHandlerIdiom(shape3.entry);
  applyExitHandlerIdiom(shape3.entry); // simulate a second handler touching the same entry
  assert.equal(shape3.entry.exitedPid, 57_832);
  assert.equal(plan(shape3).ok, true);
});

// (c) entry with pid nulled but NO exit record (exitedPid never set) -> still
// fail closed (unproven). This is the pre-#7236 shape and must remain broken
// on purpose: a nulled pid with no captured identity is not proof of anything.
test('(c) pid nulled without an exit record stays fail-closed', () => {
  const value = fixture();
  value.entry.pid = null; // no exitedPid captured
  const ownership = plan(value);
  assert.equal(ownership.ok, false);
  assert.equal(ownership.reason, 'active-entry-identity-mismatch');
});

// (d) exitedPid differs from owner_pid -> fail closed. exitedPid is not a
// bypass; it must still match the row's granted owner exactly.
test('(d) an exitedPid that disagrees with owner_pid stays fail-closed', () => {
  const value = fixture();
  value.entry.pid = null;
  value.entry.exitedPid = 1; // wrong identity entirely
  const ownership = plan(value);
  assert.equal(ownership.ok, false);
  assert.equal(ownership.reason, 'active-entry-identity-mismatch');
});

// (e) live owner (pid set, no exit) -> unproven as today. exitedPid must not
// be consulted (or must be absent) while the owner is still live, and the
// existing fail-closed 'unknown' behavior for a live/ambiguous probe is
// unchanged.
test('(e) a live owner (no exit recorded) remains unproven exactly as before', () => {
  const value = fixture();
  assert.equal(value.entry.exitedPid, undefined);
  const ownership = plan(value);
  assert.equal(ownership.ok, true, 'a live owner still resolves identity (this is not the death-proof question)');

  const liveness = classifyStalledRunLiveness({
    ownership,
    processComparison: { verdict: 'unknown', reason: 'probe-timeout' },
  });
  assert.equal(liveness.verdict, 'unknown');
  assert.equal(liveness.reason, 'probe-timeout');

  const aliveLiveness = classifyStalledRunLiveness({
    ownership,
    processComparison: { verdict: 'alive', signal: 'pid-identity' },
  });
  assert.equal(aliveLiveness.verdict, 'alive');
});

// exitedPid must never let a WRONG session, replaced entry, or differing
// launch attempt through -- every other fail-closed check from #7227 stays
// intact alongside the new identity source.
test('exitedPid does not weaken any other fail-closed check', () => {
  const wrongSession = fixture();
  applyExitHandlerIdiom(wrongSession.entry);
  wrongSession.sessionId = 'someone-else--q1';
  assert.equal(plan(wrongSession).ok, false);

  const replaced = fixture();
  applyExitHandlerIdiom(replaced.entry);
  replaced.activeEntry = { ...replaced.entry };
  const replacedResult = plan(replaced);
  assert.equal(replacedResult.ok, false);
  assert.equal(replacedResult.reason, 'active-entry-replaced');

  const staleAttempt = fixture();
  applyExitHandlerIdiom(staleAttempt.entry);
  staleAttempt.entry.launchAttemptId = 'attempt-0-stale';
  const staleResult = plan(staleAttempt);
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.reason, 'active-entry-identity-mismatch');
});
