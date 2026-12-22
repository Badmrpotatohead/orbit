// #4272 — Hard-stop guards against the coordinator child relaunch loop and malformed-child
// commits. Regression coverage for the incident where cancelled/malformed coordinator child
// rows kept relaunching (q7695/q7696 → q7699/q7700), the cancel endpoint 500'd on a
// FOREIGN KEY constraint, and null-number children committed straight to master.
//
// These tests exercise the pure DB/guard layer in src/queue.js against an isolated DB.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-coord-guard-test-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
const containment = await import('../src/coordinator-containment.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

// ── Fixtures ──────────────────────────────────────────────────────────────────
function seedCoordinator(status = 'executing', project = `proj-${randomUUID()}`) {
  const info = db.prepare(`
    INSERT INTO coordinators (project, title, status, base_commit)
    VALUES (?, 'Guard fixture', ?, 'abc123')
  `).run(project, status);
  return { project, coordinatorId: Number(info.lastInsertRowid) };
}

// A coordinator subtask child: a prompt row with coordinator_id + null prompt_number, linked
// from a subtask via queue_entry_id. Mirrors what createSubtaskQueueEntry produces.
function seedChild({ project, coordinatorId, status = 'pending', subtaskStatus = 'pending', worktree = null, withSubtask = true }) {
  const q = db.prepare(`
    INSERT INTO prompts (project, content, status, coordinator_id, cwd_override)
    VALUES (?, 'complexity: medium\nchild body', ?, ?, ?)
  `).run(project, status, coordinatorId, worktree);
  const queueId = Number(q.lastInsertRowid);
  let subtaskId = null;
  if (withSubtask) {
    const s = db.prepare(`
      INSERT INTO subtasks (coordinator_id, title, prompt, phase, status, queue_entry_id, worktree)
      VALUES (?, 'Child', 'child', 1, ?, ?, ?)
    `).run(coordinatorId, subtaskStatus, queueId, worktree);
    subtaskId = Number(s.lastInsertRowid);
  }
  return { queueId, subtaskId };
}

// ── 1. Cancel endpoint FK incident: deleting a child referenced by a subtask must not throw ──
test('deletePrompt is FK-safe for a coordinator child referenced by a subtask (no 500)', () => {
  const fx = seedCoordinator('cancelled');
  const child = seedChild({ ...fx, status: 'cancelled', subtaskStatus: 'canceled-by-parent' });

  // Pre-check: the FK is enforced — a naive direct delete would throw.
  assert.throws(() => db.prepare('DELETE FROM prompts WHERE id = ?').run(child.queueId), /FOREIGN KEY/i);

  // The hardened deletePrompt detaches the subtask first, so it never trips the FK.
  let deleted;
  assert.doesNotThrow(() => { deleted = queue.deletePrompt(child.queueId); });
  assert.equal(deleted, true);
  assert.equal(db.prepare('SELECT id FROM prompts WHERE id = ?').get(child.queueId), undefined);
  assert.equal(db.prepare('SELECT queue_entry_id FROM subtasks WHERE id = ?').get(child.subtaskId).queue_entry_id, null);
});

test('deletePrompt is idempotent for an already-deleted/already-cancelled row', () => {
  const fx = seedCoordinator('cancelled');
  const child = seedChild({ ...fx, status: 'cancelled', subtaskStatus: 'canceled-by-parent' });
  assert.equal(queue.deletePrompt(child.queueId), true);
  // Second call must not throw and reports nothing deleted.
  let second;
  assert.doesNotThrow(() => { second = queue.deletePrompt(child.queueId); });
  assert.equal(second, false);
});

// ── 2/3. Cancelled/terminal parent cannot relaunch (or worktree-recreate) a child ───────────
test('createSubtaskQueueEntry refuses to relaunch a child for a cancelled parent', async () => {
  const fx = seedCoordinator('cancelled');
  const child = seedChild({ ...fx, status: 'canceled-by-parent', subtaskStatus: 'canceled-by-parent' });
  await assert.rejects(
    queue.createSubtaskQueueEntry(child.subtaskId, fx.project, 'retry', fx.coordinatorId),
    (err) => { assert.equal(err.code, 'COORDINATOR_TERMINAL'); return true; },
  );
  // No new child row was created and the coordinator was NOT re-flipped to 'running'.
  assert.equal(db.prepare('SELECT COUNT(*) c FROM prompts WHERE coordinator_id = ?').get(fx.coordinatorId).c, 1);
  assert.equal(db.prepare('SELECT status FROM coordinators WHERE id = ?').get(fx.coordinatorId).status, 'cancelled');
});

test('createSubtaskQueueEntry refuses relaunch for failed/partial/terminal parents too', async () => {
  for (const status of ['failed', 'partial', 'blocked_by_failed_subtask', 'merged']) {
    const fx = seedCoordinator(status);
    const child = seedChild({ ...fx });
    await assert.rejects(
      queue.createSubtaskQueueEntry(child.subtaskId, fx.project, 'retry', fx.coordinatorId),
      (err) => { assert.equal(err.code, 'COORDINATOR_TERMINAL'); return true; },
      `expected terminal block for parent status ${status}`,
    );
  }
});

// ── 4. A child finishing after parent cancellation cannot commit / write completion logs ─────
test('handleSubtaskQueueCompletion discards child output when parent went terminal', async () => {
  for (const status of ['cancelled', 'failed', 'partial']) {
    const fx = seedCoordinator('executing');
    const child = seedChild({ ...fx, status: 'running', subtaskStatus: 'running' });
    db.prepare('UPDATE coordinators SET status = ? WHERE id = ?').run(status, fx.coordinatorId);

    const result = await queue.handleSubtaskQueueCompletion(child.queueId, 'completed', { commitHash: 'deadbeef' });
    assert.equal(result.discarded, true, `parent ${status} should discard`);
    const subtask = db.prepare('SELECT status, commit_hash FROM subtasks WHERE id = ?').get(child.subtaskId);
    // Output discarded: status is orphaned (not 'completed'/shipped) and NO commit is credited.
    assert.equal(subtask.status, 'orphaned_discarded');
    assert.equal(subtask.commit_hash, null);
  }
});

// ── 5/6. Malformed / null-number child without parent metadata is blocked before spawn ──────
test('assertCoordinatorChildLaunchable blocks a malformed child with no subtask linkage', () => {
  const fx = seedCoordinator('executing');
  const child = seedChild({ ...fx, withSubtask: false }); // coordinator_id set, but no subtask row
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(child.queueId);
  const guard = queue.assertCoordinatorChildLaunchable(row);
  assert.equal(guard.ok, false);
  assert.equal(guard.code, 'MISSING_COORDINATOR_METADATA');
  assert.equal(guard.childStatus, 'orphaned');
});

test('blockCoordinatorChildLaunch retires a malformed child to a terminal non-shipped status', () => {
  const fx = seedCoordinator('executing');
  const child = seedChild({ ...fx, withSubtask: false });
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(child.queueId);
  queue.blockCoordinatorChildLaunch(row, 'orphaned', 'malformed child');
  const after = db.prepare('SELECT status, prompt_number FROM prompts WHERE id = ?').get(child.queueId);
  // Never 'completed' — so the completion projection can never treat it as a shipped prompt,
  // and it carries no prompt_number to be mistaken for a real #NNNN.
  assert.equal(after.status, 'orphaned');
  assert.equal(after.prompt_number, null);
  assert.notEqual(after.status, 'completed');
});

// ── 7. assertCoordinatorChildLaunchable: terminal parent + cleanup-required sibling ─────────
test('assertCoordinatorChildLaunchable allows a well-formed child under an executing parent', () => {
  const fx = seedCoordinator('executing');
  const child = seedChild({ ...fx });
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(child.queueId);
  assert.equal(queue.assertCoordinatorChildLaunchable(row).ok, true);
});

test('assertCoordinatorChildLaunchable blocks when a cleanup-required sibling exists', () => {
  const fx = seedCoordinator('executing');
  seedChild({ ...fx, status: 'orphaned', subtaskStatus: 'orphaned' }); // cleanup-required sibling
  const child = seedChild({ ...fx });
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(child.queueId);
  const guard = queue.assertCoordinatorChildLaunchable(row);
  assert.equal(guard.ok, false);
  assert.equal(guard.code, 'CLEANUP_REQUIRED_SIBLING');
  assert.equal(guard.childStatus, 'cleanup_required');
});

test('assertCoordinatorChildLaunchable exempts the COORDINATOR EXECUTION container row', () => {
  const fx = seedCoordinator('executing');
  const q = db.prepare(`
    INSERT INTO prompts (project, content, status, coordinator_id)
    VALUES (?, 'COORDINATOR EXECUTION:\norchestrate', 'running', ?)
  `).run(fx.project, fx.coordinatorId);
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(q.lastInsertRowid));
  assert.equal(queue.assertCoordinatorChildLaunchable(row).ok, true);
});

test('coordinator containment blocks missing worktree, main-root cwd, and absolute path escape', () => {
  const fx = seedCoordinator('executing');
  const child = seedChild({ ...fx, worktree: null });
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(child.queueId);
  const projectRoot = 'C:/Sivants Projects/Orbit';
  const worktree = 'C:/Sivants Projects/Orbit/.worktrees/coord-1-sub-1';

  assert.equal(containment.validateCoordinatorChildContainment({ row, projectRoot, spawnCwd: projectRoot }).code, 'COORDINATOR_WORKTREE_REQUIRED');
  assert.equal(containment.validateCoordinatorChildContainment({ row, projectRoot, assignedWorktree: worktree, spawnCwd: projectRoot }).code, 'COORDINATOR_MAIN_ROOT_CWD');
  assert.equal(containment.validateCoordinatorChildContainment({ row, projectRoot, assignedWorktree: worktree, spawnCwd: worktree, commandText: `edit ${projectRoot}/src/server.js` }).code, 'COORDINATOR_ABSOLUTE_PATH_ESCAPE');
  assert.equal(containment.validateCoordinatorChildContainment({ row, projectRoot, assignedWorktree: worktree, spawnCwd: worktree, commandText: 'edit src/server.js' }).ok, true);
});

test('coordinator containment detects main/master branch escape', () => {
  const fx = seedCoordinator('executing');
  const child = seedChild({ ...fx, worktree: 'C:/tmp/coord-1-sub-1' });
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(child.queueId);
  assert.equal(containment.detectCoordinatorMainBranchEscape({ row, branch: 'master' }).code, 'COORDINATOR_MAIN_BRANCH_COMMIT');
  assert.equal(containment.detectCoordinatorMainBranchEscape({ row, branch: 'coord-1-sub-1' }).ok, true);
});

// ── 8. isCoordinatorLaunchable + resumeStalledCoordinator hard stop ──────────────────────────
test('isCoordinatorLaunchable reports terminal for cancelled, launchable for executing', () => {
  const cancelled = seedCoordinator('cancelled');
  const executing = seedCoordinator('executing');
  assert.equal(queue.isCoordinatorLaunchable(cancelled.coordinatorId).ok, false);
  assert.equal(queue.isCoordinatorLaunchable(cancelled.coordinatorId).code, 'COORDINATOR_TERMINAL');
  assert.equal(queue.isCoordinatorLaunchable(executing.coordinatorId).ok, true);
});

test('resumeStalledCoordinator is a no-op for a cancelled parent (never re-drives children)', async () => {
  const fx = seedCoordinator('cancelled');
  seedChild({ ...fx, status: 'pending', subtaskStatus: 'pending' });
  const before = db.prepare('SELECT COUNT(*) c FROM prompts WHERE coordinator_id = ?').get(fx.coordinatorId).c;
  const res = await queue.resumeStalledCoordinator(fx.coordinatorId, { projectRoot: null, minIdleMs: 0 });
  assert.equal(res.action, 'noop');
  assert.match(res.reason, /coordinator-terminal/);
  // No new children spawned.
  assert.equal(db.prepare('SELECT COUNT(*) c FROM prompts WHERE coordinator_id = ?').get(fx.coordinatorId).c, before);
});

// ── Cancel endpoint idempotency for an already-cancelled child row ───────────────────────────
test('cancelCoordinatorCascade is idempotent for an already-cancelled coordinator', () => {
  const fx = seedCoordinator('executing');
  const child = seedChild({ ...fx, status: 'pending', subtaskStatus: 'pending' });
  const first = queue.cancelCoordinatorCascade(fx.coordinatorId, { reason: 'first', source: 'test' });
  assert.deepEqual(first.cancelled, [child.queueId]);
  // Second cascade: child already retired → skipped, no throw, coordinator stays cancelled.
  let second;
  assert.doesNotThrow(() => { second = queue.cancelCoordinatorCascade(fx.coordinatorId, { reason: 'second', source: 'test' }); });
  assert.ok(second.skipped.includes(child.queueId));
  assert.equal(db.prepare('SELECT status FROM coordinators WHERE id = ?').get(fx.coordinatorId).status, 'cancelled');
});
