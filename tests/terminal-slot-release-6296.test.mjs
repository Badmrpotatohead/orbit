// Prompt #6296 — a run that has ended must return its dependency-pool slot.
//
// Ground truth from the 2026-08-12 outage, Mac node. Three prompts shipped and
// all three kept their slots; the pool read 3/3 with nothing running and the
// next prompt could not dispatch. Orbit's own telemetry named the cause:
//
//   q649 cleanup-failure | Dependency pool cleanup deferred because the owner
//        process is still live. | {"slotId":1,"liveOwner":true}
//
// The release runs inside the exit handler for that very process. Sampling
// liveness there races the shell wrapper's teardown, so the run's own exit is
// what convinces the code the run has not exited. Nothing retries: the slot is
// left 'owned', and #6293's leases cover cleanup-pending / provisioning /
// preparing / native_verifying / rebuilding — never 'owned'.
//
// A second row (q650) failed differently and silently: the release is gated on
// the queue row's status, the terminal write is deferred on that arc, so the
// row still read 'finalizing' and the whole block was skipped with no log line.
//
// Both modes plus the discarded block cause are covered here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'acorn';

import { ensureRunLifecycleSchema, returnDependencyPoolSlot } from '../src/worktree-run-isolation.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { DatabaseSync } from './helpers/sqlite.mjs';

const OWNER_PID = 424242;
const RUN_TOKEN = 'run-6296-token';
const WORKTREE = '/tmp/orbit-6296/.worktrees/dependency-pool/slot-1';

function fixture() {
  const db = new DatabaseSync(':memory:');
  ensureRunLifecycleSchema(db);
  const ownership = {
    queueRowId: 1, runToken: RUN_TOKEN, slotId: 1,
    worktreePath: WORKTREE, runBranch: 'run/q1', baselineCommit: 'a'.repeat(40),
  };
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token, owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES ('orbit', 1, ?, 'owned', 1, ?, ?, '2026-08-12T22:00:00.000Z', '2026-08-12T22:00:00.000Z', '2026-08-12T22:00:00.000Z')`)
    .run(WORKTREE, RUN_TOKEN, OWNER_PID);
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES (1, 'orbit', 'running', ?, ?, '2026-08-12T22:00:00.000Z', '2026-08-12T22:00:00.000Z', '2026-08-12T22:00:00.000Z')`)
    .run(JSON.stringify(ownership), OWNER_PID);
  return db;
}

// A generic liveness sample taken during the owner's own teardown still reports
// the PID as alive. That reading must not be silent.
test('a deferred slot return names which blocker fired', async () => {
  const db = fixture();
  const result = await returnDependencyPoolSlot({
    db,
    projectRoot: '/tmp/orbit-6296',
    queueRowId: 1,
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
  });

  assert.equal(result.ok, false, 'a live owner must still block the return');
  assert.equal(result.liveOwner, true);
  assert.equal(result.reason, 'live-owner', 'the blocker must be named for the caller');
  assert.match(
    String(result.error || ''),
    /still reads live/,
    'the caller logs error || reason || "cleanup pending"; an empty error made five causes indistinguishable',
  );
  assert.equal(result.slotId, 1, 'the caller needs the slot id to report which slot is held');
});

// The exit handler knows this PID died — it watched it. That override has to
// reach the identity check, or the run's own exit blocks its own cleanup.
test('an ownerIsLive override for the exited PID clears the live-owner gate', async () => {
  const db = fixture();
  const seen = [];
  const result = await returnDependencyPoolSlot({
    db,
    projectRoot: '/tmp/orbit-6296',
    queueRowId: 1,
    // Scoped exactly as the exit handler scopes it: this one PID is known dead,
    // every other PID still has to prove itself.
    ownerIsLive: (pid) => { seen.push(pid); return pid !== OWNER_PID; },
    verifyOwner: async () => {
      throw new Error('verifyOwner must not be consulted once ownerIsLive answers');
    },
    // Fail fast right after the gate; this test only proves the gate is passed.
    preservationRunGit: async () => ({ ok: false, status: 1, stdout: '', stderr: 'stub' }),
    runGit: async () => ({ ok: false, status: 1, stdout: '', stderr: 'stub' }),
  });

  assert.deepEqual(seen, [OWNER_PID], 'the override must be asked about the recorded owner PID');
  assert.notEqual(result.liveOwner, true, 'the exited owner must not read as live');
  assert.notEqual(result.reason, 'live-owner');
});

// Source gate: the release block in the exit handler must keep passing the
// override and must not gate solely on a queue-row status that is written later.
test('the observed process-exit path owns slot return before verdict publication', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  parse(source, { ecmaVersion: 'latest', sourceType: 'module' }); // must stay parseable

  const start = source.indexOf('async function handleProcessExit');
  const end = source.indexOf('function _getSpawnClaudeCodeImplementation', start);
  const block = source.slice(start, end);

  assert.match(block, /ownerIsLive,/, 'the release must pass the exit-scoped liveness override');
  assert.match(block, /_exitedAgentPid/, 'the override must be scoped to the PID this arc watched exit');
  assert.match(block, /await _returnObservedExitSlot\(\)/);
  assert.ok(
    block.indexOf('await _returnObservedExitSlot()') < block.indexOf("if (['conflict', 'dependency-manifest-incompatible', 'release-gated', 'publication-deferred']"),
    'slot return must run before a blocked integration can return from exit handling',
  );
  assert.doesNotMatch(block, /_TERMINAL_RELEASE_STATUSES/, 'slot return must not depend on a terminal queue verdict');
});
