// q11147 (canary-a #61, parity round 4, 2026-08-29): one launch timeout turned
// a prompt into a permanently unrunnable row.
//
// A 180s deadline fired during worktree-provisioning-and-process-registration.
// The abort abandoned the launch but left its Codex child alive inside the run
// worktree, so the worktree could not be removed and every retry hit
// `disowned-orphan-not-removable`. After that orphan was cleared by hand the
// NEXT retry refused on a different stale artifact: a `runner_process_ownership`
// row in state REGISTERED whose pid (54656) was already dead. The row exhausted
// 3/3 attempts and published a canonical FAILED verdict for work that never ran.
//
// `establishLaunchIntent` refuses whenever a REGISTERED or VERIFIED ownership
// record exists, without ever asking whether that record's process is still
// alive. Section 1.4: "Record observations, derive conclusions… the process
// table knows what is alive." A record naming a dead pid is not an active
// owner; it is a leftover, and it must not be able to block a launch forever.
//
// A record whose process IS alive must still block — that is the whole point of
// the guard, and double-spawning a billable runner is the failure it prevents.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

import {
  OWNERSHIP_STATES,
  ensureProcessOwnershipSchema,
  establishLaunchIntent,
} from '../src/verified-process-ownership.js';

const dir = mkdtempSync(join(tmpdir(), 'orbit-launch-intent-'));
process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });

// node:sqlite is unavailable under the Electron test runner; better-sqlite3 is
// the driver the product itself uses.
const Database = createRequire(import.meta.url)('better-sqlite3');
const db = new Database(join(dir, 'queue.db'));
ensureProcessOwnershipSchema(db);

// A pid that cannot exist: above the platform maximum on every OS we run on.
const DEAD_PID = 4_194_303;
const LIVE_PID = process.pid;

let rowSeq = 0;
function seedOwnership(pid, state) {
  const queueRowId = 11147 + (rowSeq += 1);
  const intent = establishLaunchIntent(db, {
    queueRowId,
    project: 'canary-a',
    runToken: `run-${queueRowId}`,
    launchAttemptId: `attempt-${queueRowId}`,
    sessionId: `canary-a--q${queueRowId}`,
    runnerType: 'codex',
    serverInstanceId: 'server-1',
    leaseDeadline: new Date(Date.now() + 600_000).toISOString(),
    maxAttemptDeadline: new Date(Date.now() + 600_000).toISOString(),
    maxDurationMs: 600_000,
  });
  assert.equal(intent.ok, true, `seed intent refused: ${intent.reason}`);
  // Drive the record into the blocking state with the pid under test, the way a
  // real registration would.
  db.prepare(`
    UPDATE runner_process_ownership SET pid = ?, ownership_state = ? WHERE queue_row_id = ?
  `).run(pid, state, queueRowId);
  return queueRowId;
}

const relaunch = (queueRowId) => establishLaunchIntent(db, {
  queueRowId,
  project: 'canary-a',
  runToken: `run-${queueRowId}-retry`,
  launchAttemptId: `attempt-${queueRowId}-retry`,
  sessionId: `canary-a--q${queueRowId}`,
  runnerType: 'codex',
  serverInstanceId: 'server-1',
  leaseDeadline: new Date(Date.now() + 600_000).toISOString(),
  maxAttemptDeadline: new Date(Date.now() + 600_000).toISOString(),
  maxDurationMs: 600_000,
});

for (const state of [OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED]) {
  test(`a ${state} ownership record whose process is DEAD does not block a relaunch`, () => {
    const queueRowId = seedOwnership(DEAD_PID, state);
    const result = relaunch(queueRowId);
    assert.notEqual(
      result.reason,
      'active-ownership-record-exists',
      `a dead pid blocked the relaunch — this is the q11147 permanently-unrunnable row`,
    );
    assert.equal(result.ok, true, `relaunch refused: ${result.reason}`);
  });

  test(`a ${state} ownership record whose process is ALIVE still blocks`, () => {
    const queueRowId = seedOwnership(LIVE_PID, state);
    const result = relaunch(queueRowId);
    assert.equal(result.ok, false, 'a live owner must never be double-spawned');
    assert.equal(result.reason, 'active-ownership-record-exists');
  });
}

test('a record with no usable pid is treated as stale, not as a live owner', () => {
  const queueRowId = seedOwnership(0, OWNERSHIP_STATES.REGISTERED);
  const result = relaunch(queueRowId);
  assert.equal(result.ok, true, `an unusable pid blocked the relaunch: ${result.reason}`);
});
