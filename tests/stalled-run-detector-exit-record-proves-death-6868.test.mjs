// q11319 (prompt #6868): agent_cli_processes recorded exited_at + exit_code: 0
// for the exact identity match, but os_start_identity was never backfilled
// (NULL). planStalledRunDetectorOwnership's registry filter required
// os_start_identity to be non-empty unconditionally, so a durably-recorded
// exit with a NULL os_start_identity produced zero matches -> 'process-registry-
// unbound' -> the sweep preserved running ownership forever even though Orbit
// itself had already recorded a clean exit. os_start_identity exists to defeat
// PID reuse while a process may still be *live*; it is not needed to trust a
// registry row that already carries a recorded exit. These assertions pin
// that a recorded exit lets a NULL os_start_identity row match (death
// provable), while a live-candidate row (no recorded exit) with a NULL
// os_start_identity must still fail closed exactly as before.
import test from 'node:test';
import assert from 'node:assert/strict';

import { planStalledRunDetectorOwnership } from '../src/stalled-run-detector-ownership.js';

function fixture() {
  const child = { pid: 31704 };
  const entry = {
    queueRowId: 11319,
    project: 'orbit',
    sessionId: 'orbit--q11319',
    launchAttemptId: 'attempt-1',
    pid: 31704,
    startTime: 20_000,
    exitCode: null,
    _child: child,
  };
  const row = {
    id: 11319,
    project: 'orbit',
    status: 'running',
    verdict: null,
    cancelled_by_user: 0,
    owner_pid: 31704,
    owner_session_id: 'orbit--q11319',
    launch_attempt_id: 'attempt-1',
    state_entered_at: 20_100,
    metadata: JSON.stringify({ launchAcceptedAt: new Date(20_100).toISOString() }),
  };
  const processRow = {
    id: 4469,
    queue_row_id: 11319,
    project: 'orbit',
    session_id: 'orbit--q11319',
    pid: 31704,
    os_start_identity: null,
    started_at_ms: 20_000,
    exited_at: null,
    exit_code: null,
    exit_signal: null,
  };
  return { row, entry, activeEntry: entry, child, processRows: [processRow], processRow, sessionId: 'orbit--q11319' };
}

function plan(value, patch = {}) {
  return planStalledRunDetectorOwnership({ ...value, ...patch });
}

test('q11319: a recorded exit with NULL os_start_identity still resolves ownership (death is provable)', () => {
  const value = fixture();
  value.processRow.exited_at = '2026-08-31 20:49:01.046';
  value.processRow.exit_code = 0;
  const result = plan(value);
  assert.equal(result.ok, true, 'a durably recorded exit must not be blocked by a missing os_start_identity');
  assert.equal(result.processRow.id, 4469);
  assert.equal(result.request.osStartIdentity, null);
});

test('a live-candidate row (no recorded exit) with NULL os_start_identity still refuses as unbound', () => {
  const value = fixture();
  // exited_at/exit_code/exit_signal all remain null -> this row could still be
  // a live process, so the PID-reuse guard must stay in force.
  const result = plan(value);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'process-registry-unbound');
});

test('exit_signal alone (no exit_code) is enough recorded-exit evidence to relax the requirement', () => {
  const value = fixture();
  value.processRow.exit_signal = 'SIGKILL';
  const result = plan(value);
  assert.equal(result.ok, true);
});

test('existing behaviour with a populated os_start_identity is unchanged', () => {
  const live = fixture();
  live.processRow.os_start_identity = '31704:current';
  const liveResult = plan(live);
  assert.equal(liveResult.ok, true);
  assert.equal(liveResult.request.osStartIdentity, '31704:current');

  const exited = fixture();
  exited.processRow.os_start_identity = '31704:current';
  exited.processRow.exited_at = '2026-08-31 20:49:01.046';
  exited.processRow.exit_code = 0;
  const exitedResult = plan(exited);
  assert.equal(exitedResult.ok, true);
  assert.equal(exitedResult.request.osStartIdentity, '31704:current');
});

test('two matching registry rows are still ambiguous even when both carry a recorded exit', () => {
  const value = fixture();
  value.processRow.exited_at = '2026-08-31 20:49:01.046';
  value.processRow.exit_code = 0;
  value.processRows.push({ ...value.processRow, id: 4470 });
  const result = plan(value);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'process-registry-ambiguous');
});
