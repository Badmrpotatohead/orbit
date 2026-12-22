// #8462 — two orbit dependency-pool slots were held for five days by finished
// rows, and the recurring slot-ownership reconciler said nothing.
//
// Live evidence (orbit, 2026-10-30 .. 2026-11-04), reproduced against a copy of
// queue.db with the real reconciler, real protection inspection and the real
// post-claim retirement (mutating Git blocked):
//   slot 1: state=owned, owner q13082 (#8417, superseded -> q13083 shipped)
//   slot 2: state=unavailable, owner q13084 (#8420, superseded -> q13090
//           shipped), last_error "... previous run q13084 has no confirmed
//           finished attempt." (pool-scratch-cleanup assertPreviousOwner,
//           written while q13084 was still retrying)
// Both run branches were already on origin/master and both worktrees were dirty
// only with Orbit-regenerated rule files plus the pool owner marker. On disk the
// marker named an EARLIER launch attempt of the same row (relaunch churn), whose
// launch_released payload carried no settlement proof. retireUnregisteredRunOwnership
// refused at verifyCleanupMarker: "owner marker belongs to another attempt",
// because priorPoolOwnerSettled never treated the holder row's own terminal state
// as proof. The reconciler then pushed that reason into `retained` and nobody
// read it: no escalation row existed for either slot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as iso from '../src/worktree-run-isolation.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';
import { PROCESS_IDENTITY_RESULTS as ID } from '../src/process-identity-authority.js';
import {
  SLOT_OWNERSHIP_RECONCILE_INTERVAL_MS,
  inspectSlotOwnershipProtection,
  listSlotOwnershipEscalations,
  reconcileSlotOwnershipInvariant,
} from '../src/slot-ownership-reconciler.js';
import { DEAD_PID, clearProcesses, clearServices, runGit, git, fixture, assertReleased }
  from './helpers/slot-leak-8368-fixture.mjs';

// The live shape: a superseded row whose two launch attempts were both released
// without settlement proof; the slot's marker names the first one.
function deadHeldSlot(f, { queueRowId, successorId, slotState, lastError = null, unsettledAttempt = false }) {
  f.addRow(queueRowId, 'superseded');
  f.addRow(successorId, 'completed', { retryOf: queueRowId });
  const noProof = { failureClass: 'launch_deadline_wait', operationSettled: false, childExitConfirmed: false };
  f.attempt(queueRowId, 'attempt-1', 'launch_released', noProof, { failureStage: 'project_launch_deadline' });
  f.attempt(queueRowId, 'attempt-2', unsettledAttempt ? 'claimed' : 'launch_released', noProof,
    { failureStage: 'project_launch_deadline' });
  const owner = f.ownership(queueRowId, 'run-2', 'attempt-2');
  const path = f.buildSlot(1, { state: slotState, owner, marker: {
    queueRowId, runToken: 'run-1', launchAttemptId: 'attempt-1', ownerRole: 'provisioner', slotId: 1,
    ownerPid: DEAD_PID, ownerProcessStartedAt: `${DEAD_PID}:2026-10-30T02:11:17.080Z` } });
  if (lastError) f.db.prepare('UPDATE worktree_dependency_pool SET last_error = ? WHERE slot_id = 1').run(lastError);
  // The run committed on its branch and that commit is integrated.
  git(path, ['checkout', '-b', owner.runBranch]);
  writeFileSync(join(path, 'AGENTS.md'), 'rules v1\n');
  writeFileSync(join(path, 'source.txt'), 'landed\n');
  git(path, ['add', 'AGENTS.md', 'source.txt']);
  git(path, ['commit', '-m', `[Orbit] Prompt #${queueRowId}`]);
  git(f.projectRoot, ['merge', '--ff-only', owner.runBranch]);
  // Orbit later regenerated the rule file in the slot: scaffold dirt only.
  writeFileSync(join(path, 'AGENTS.md'), 'rules v2 (regenerated)\n');
  f.lifecycleRow(owner, 'cleanup-pending');
  return { owner, path };
}

// The spine's call shape (worktree-recovery-spine.js), with fixture authorities.
function sweep(f, now, logs = []) {
  return reconcileSlotOwnershipInvariant({
    db: f.db,
    projectRootsBySlug: { [f.slug]: f.projectRoot },
    canonicalRefsBySlug: { [f.slug]: 'refs/heads/master' },
    now,
    verifyOwner: async () => ID.DEAD,
    inspectProtection: inspectSlotOwnershipProtection,
    detectWorktreeProcesses: clearProcesses,
    detectPersistentServices: clearServices,
    runGit,
    log: line => logs.push(line),
    retirePostClaimOwnership: ({ candidate }) => iso.retireUnregisteredRunOwnership({
      db: f.db, projectRoot: f.projectRoot, queueRowId: candidate.queueRowId, worktreeConfig: f.worktreeConfig,
      verifyOwner: async () => ID.DEAD, ownerIsLive: false, runGit, detectWorktreeProcesses: clearProcesses,
      detectPersistentServices: clearServices, schedule: () => {}, log: () => {}, nullOwnerGraceMs: 0,
    }),
  });
}

for (const shape of [
  { label: 'slot 1: owned by a superseded row with a shipped successor', slotState: 'owned' },
  { label: 'slot 2: latched unavailable by the "no confirmed finished attempt" refusal', slotState: 'unavailable',
    lastError: "Keeping slot 1's worktree and scratch files: previous run q13084 has no confirmed finished attempt." },
]) {
  test(`#8462 ${shape.label} is released by the existing reconciler`, async t => {
    const f = fixture(t);
    deadHeldSlot(f, { queueRowId: 13084, successorId: 13090, ...shape });

    // Master: retained with "owner marker belongs to another attempt", no row.
    const result = await sweep(f, Date.now());
    assert.deepEqual(result.retained.map(item => item.reason), [], JSON.stringify(result.retained.map(item => item.reason)));
    assert.deepEqual(result.repaired.map(item => item.queueRowId), [13084]);
    assertReleased(f, 1, shape.label);
    assert.equal(f.lifecycle(13084).state, 'cleaned');
    assert.equal(git(f.projectRoot, ['merge-base', '--is-ancestor', 'master', 'master']), '');
    assert.equal(git(f.projectRoot, ['show', 'master:source.txt']), 'landed', 'integrated work is untouched');
    assert.equal(f.prompt(13090).status, 'completed', 'the successor is untouched');
  });
}

test('#8462 a terminal slot the reconciler keeps is reported with its reason, loudly after one more sweep', async t => {
  const f = fixture(t);
  // An attempt still `claimed` is a real protection: the row's last attempt
  // may still be running, so the slot must stay held.
  deadHeldSlot(f, { queueRowId: 13082, successorId: 13083, slotState: 'owned', unsettledAttempt: true });
  const logs = [];
  const start = Date.now();

  const first = await sweep(f, start, logs);
  assert.equal(first.repaired.length, 0);
  assert.equal(f.row(1).owner_queue_row_id, 13082, 'the slot stays held');
  assert.match(first.retained[0].reason, /owner marker belongs to another attempt/);
  const observed = f.db.prepare(`SELECT * FROM worktree_slot_ownership_escalations
    WHERE slot_id = 1 AND queue_row_id = 13082`).all();
  assert.equal(observed.length, 1, 'the first sweep records the retention');
  assert.equal(observed[0].status, 'observing');
  assert.match(observed[0].detail, /held by finished q13082.*owner marker belongs to another attempt/);
  assert.equal(listSlotOwnershipEscalations(f.db).length, 0, 'one sweep does not alarm');

  const second = await sweep(f, start + SLOT_OWNERSHIP_RECONCILE_INTERVAL_MS, logs);
  assert.equal(second.repaired.length, 0);
  const open = listSlotOwnershipEscalations(f.db);
  assert.equal(open.length, 1);
  assert.equal(open[0].divergenceClass, 'full-pool-zero-live-owners');
  assert.equal(open[0].slotId, 1);
  assert.ok(logs.some(line => /\[ERROR\].*slot 1=q13082 held by finished owner, retained: .*owner marker belongs to another attempt/.test(line)), logs.join('\n'));
  const [entry] = buildNeedsYouEntries({ slotOwnershipEscalations: open });
  assert.equal(entry.title, 'Dependency-pool slot 1 is held with no live owner');
  assert.deepEqual(entry.actions[0], { type: 'release-slot', slotId: 1, queueRowId: 13082 });

  // The attempt settles: the same reconciler releases the slot and the
  // invariant row resolves itself on the next sweep.
  f.settle(13082, 'attempt-2', 'launch_released',
    { failureClass: 'launch_deadline_wait', operationSettled: false, childExitConfirmed: false });
  const third = await sweep(f, start + 2 * SLOT_OWNERSHIP_RECONCILE_INTERVAL_MS, logs);
  assert.deepEqual(third.repaired.map(item => item.queueRowId), [13082]);
  assertReleased(f, 1, 'after settlement');
  await sweep(f, start + 3 * SLOT_OWNERSHIP_RECONCILE_INTERVAL_MS, logs);
  assert.equal(listSlotOwnershipEscalations(f.db).length, 0);
});
