// q11079 (canary-a #42, parity round 1, 2026-08-29): the silent evidence-gate death.
//
// The agent worked 6m59s, committed, merged and integrated — its work commit
// and its merge are both ancestors of master. Its completion report latched
// correctly with the right commit hash. Then the log goes SILENT: no
// adjudication, no refusal, no park. The row read `running` for 36 minutes
// holding a slot, and settled only when the Codex process finally exited.
//
// `_verifyPtyLatchedReportSignals` (src/server.js) consults
// planPtyReportDetectorIdentity and then:
//
//     if (!_identityBefore.ok) { _shouldRearm = _identityBefore.retryable === true; return; }
//
// Only two of the six refusal reasons carry `retryable`. Every other refusal
// abandons the verification chain permanently, with nothing logged — the exact
// death the function's own DIAGNOSTIC comment warns about: "whenever it is
// taken NOBODY reschedules and the verification chain dies silently… If a row
// is stuck unverified, look for this line first."
//
// Two of those reasons are transient by nature and must re-arm:
//   - `queue-row-missing`: a row read can lose a race with a concurrent write.
//   - `active-entry-missing` when the entry is simply absent (already retryable).
// Two are genuinely terminal and must NOT re-arm, or a dead session spins forever:
//   - `pty-closing`: the exit path owns settlement from here.
//   - `terminal-owner-precedence`: the row already has a verdict, or the
//     operator cancelled it. The report no longer decides anything.
//
// `pty-owner-identity-mismatch` stays non-retryable — a genuinely different
// owner must not be waited on — but it must never be SILENT again, so the
// plan now names every refusal for the caller to log.
import test from 'node:test';
import assert from 'node:assert/strict';

import { planPtyReportDetectorIdentity } from '../src/pty-report-detector-ownership.js';

const SESSION = 'canary-a--q11079';
const ROW_ID = 11079;
const PID = 50904;

function liveEntry(overrides = {}) {
  const child = { pid: PID, _ptyMode: true };
  return {
    entry: {
      pid: PID,
      _child: child,
      _ptyMode: true,
      exitCode: null,
      queueRowId: ROW_ID,
      slug: 'canary-a',
      sessionId: SESSION,
      launchAttemptId: 'attempt-1',
      ...overrides,
    },
    child,
  };
}

const liveRow = (overrides = {}) => ({
  id: ROW_ID,
  project: 'canary-a',
  status: 'running',
  verdict: null,
  cancelled_by_user: 0,
  owner_pid: PID,
  owner_session_id: SESSION,
  launch_attempt_id: 'attempt-1',
  ...overrides,
});

function plan({ row, entryOverrides = {}, ...rest } = {}) {
  const { entry, child } = liveEntry(entryOverrides);
  return planPtyReportDetectorIdentity({
    queueRowId: ROW_ID,
    sessionId: SESSION,
    row,
    entry,
    activeEntry: entry,
    wrappedChild: child,
    ...rest,
  });
}

test('a healthy live owner is accepted, unchanged', () => {
  const result = plan({ row: liveRow() });
  assert.equal(result.ok, true, `healthy identity refused: ${result.reason}`);
});

test('a row that lost a read race is RETRYABLE, so the chain re-arms', () => {
  const result = plan({ row: null });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'queue-row-missing');
  assert.equal(
    result.retryable,
    true,
    'a missing row read abandoned the latched report forever — this is the q11079 death',
  );
});

test('every refusal names itself so the caller can never fail silently', () => {
  const refusals = [
    plan({ row: liveRow(), cleanupStarted: true }),
    plan({ row: null }),
    plan({ row: liveRow({ status: 'completed' }) }),
    plan({ row: liveRow({ owner_pid: 999999 }) }),
    planPtyReportDetectorIdentity({ queueRowId: null, sessionId: SESSION }),
  ];
  for (const refusal of refusals) {
    assert.equal(refusal.ok, false);
    assert.ok(
      typeof refusal.reason === 'string' && refusal.reason.length > 0,
      'a refusal with no reason is an invisible stall',
    );
  }
});

test('genuinely terminal refusals still do NOT re-arm', () => {
  // The exit path owns settlement once the PTY is closing.
  const closing = plan({ row: liveRow(), cleanupStarted: true });
  assert.equal(closing.reason, 'pty-closing');
  assert.notEqual(closing.retryable, true, 'a closing PTY must not be waited on forever');

  // The row already reached a verdict; the report decides nothing now.
  const settled = plan({ row: liveRow({ status: 'completed', verdict: 'shipped' }) });
  assert.equal(settled.reason, 'terminal-owner-precedence');
  assert.notEqual(settled.retryable, true, 'a settled row must not be waited on forever');

  // An operator cancellation is terminal too.
  const cancelled = plan({ row: liveRow({ cancelled_by_user: 1 }) });
  assert.equal(cancelled.reason, 'terminal-owner-precedence');
  assert.notEqual(cancelled.retryable, true);
});

test('a genuinely different owner is refused and is not retried', () => {
  const mismatch = plan({ row: liveRow({ owner_pid: 999999 }) });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'pty-owner-identity-mismatch');
  assert.notEqual(mismatch.retryable, true, 'another process owning the row must not be waited on');
});
