import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-prepull-hold-${randomUUID()}`);
const projectsRoot = join(testDir, 'projects');
mkdirSync(testDir, { recursive: true });
mkdirSync(projectsRoot, { recursive: true });
writeFileSync(join(testDir, 'config.json'), `${JSON.stringify({ projectsRoot })}\n`);
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
const paths = await import('../src/paths.js');
const { decideQueueParallelConflict } = await import('../src/blast-radius-overlap.js');
const { ensureRunLifecycleSchema, retireUnregisteredRunOwnership } = await import('../src/worktree-run-isolation.js');
await queue.initQueue();

test.after(() => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function row(id) {
  return queue.getById(id);
}

function metadata(id) {
  const raw = row(id)?.metadata;
  if (!raw) return {};
  return typeof raw === 'object' ? raw : JSON.parse(raw);
}

test('untracked .orbit/runs result reports are queue churn, not launch-blocking files', () => {
  assert.equal(paths.isQueueChurnPath('.orbit/runs/8227.result.json'), true);
  assert.equal(paths.isQueueChurnPath('.\\.orbit\\runs\\8228.result.json'), true);
  assert.equal(paths.isQueueChurnPath('.orbit/runs/8228.result.json.tmp'), false);
  assert.deepEqual(paths.partitionQueueChurnPaths(['.orbit/runs/8227.result.json']).onlyChurn, true);
});

test('regenerated truth-surface inventory is queue churn, not a launch-blocking file', () => {
  assert.equal(paths.isQueueChurnPath('truth-surface-inventory.json'), true);
});

test('tracked Claude local settings are queue churn but nearby settings paths are not', () => {
  assert.equal(paths.isQueueChurnPath('.claude/settings.local.json'), true);
  assert.equal(paths.isQueueChurnPath('.claude/settings.json'), false);
  assert.deepEqual(
    paths.partitionQueueChurnPaths(['.claude/settings.local.json', '.claude/settings.json']),
    { churn: ['.claude/settings.local.json'], nonChurn: ['.claude/settings.json'], onlyChurn: false },
  );
});

test('same-project pre-pull collision parks later prompt outside claimable statuses', () => {
  const project = `collision-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #1 - collision wait');
  const claim = queue.claimPromptForRunner(id, { source: 'test-prepull' });
  assert.equal(claim.ok, true);

  const changed = queue.setPreLaunchHold(
    id,
    'active_pre_pull',
    `Waiting for active pre-pull on ${project}; another queued prompt is syncing this project.`,
    { project },
  );

  assert.equal(changed, true);
  assert.equal(row(id).status, 'waiting');
  assert.equal(row(id).error.includes('Pre-pull already running'), false);
  assert.equal(metadata(id).preLaunchHold.reason, 'active_pre_pull');
  assert.equal(queue.dequeue(project), null);

  assert.equal(queue.releasePreLaunchHolds(project, 'active_pre_pull'), 1);
  assert.equal(row(id).status, 'pending');
});

test('stash restore failure remains visibly held until re-scan releases it', () => {
  const project = `restore-failure-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #2 - restore failure');
  const claim = queue.claimPromptForRunner(id, { source: 'test-prepull' });
  assert.equal(claim.ok, true);

  const message = 'Pre-pull stash restore could not be completed transactionally for unknown files. Resolve manually, then click Re-scan in the dashboard.';
  assert.equal(queue.setPreLaunchHold(id, 'pre_pull_failed', message, { project, queueRowId: id }), true);
  assert.equal(row(id).status, 'waiting');
  assert.equal(row(id).error, message);
  assert.equal(metadata(id).preLaunchHold.reason, 'pre_pull_failed');
  assert.equal(queue.dequeue(project), null);

  assert.equal(queue.releasePreLaunchHolds(project, 'pre_pull_failed'), 1);
  const claimedAfterRescan = queue.dequeue(project);
  assert.equal(claimedAfterRescan?.id, id);
  assert.equal(claimedAfterRescan?.status, 'launching');
});

test('explicit hard lock parks before launch without terminal failure fields', () => {
  const project = `hard-lock-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #3 - hard lock hold');
  const otherId = queue.enqueue(project, '[Orbit] Prompt #4 - second hard lock hold');
  const claim = queue.claimPromptForRunner(id, { source: 'test-hard-lock' });
  assert.equal(claim.ok, true);
  const otherClaim = queue.claimPromptForRunner(otherId, { source: 'test-hard-lock' });
  assert.equal(otherClaim.ok, true);

  const message = 'Waiting: this prompt is blocked by a hard lock on src/chat.js from #4648.';
  assert.equal(queue.setPreLaunchHold(id, 'hard_lock', message, { project, queueRowId: id }), true);
  assert.equal(queue.setPreLaunchHold(otherId, 'hard_lock', message, { project, queueRowId: otherId }), true);

  const held = row(id);
  assert.equal(held.status, 'waiting');
  assert.equal(held.launch_state, null);
  assert.equal(held.completed_at, null);
  assert.equal(held.terminal_reason, null);
  assert.equal(metadata(id).preLaunchHold.reason, 'hard_lock');
  assert.equal(metadata(id).preLaunchHold.message, message);
  assert.equal(queue.dequeue(project), null);

  assert.equal(queue.releasePreLaunchHold(id, 'hard_lock'), true);
  assert.equal(row(id).status, 'pending');
  assert.equal(row(otherId).status, 'waiting');
});

test('parallel overlap consumes a normal isolated slot and records only a warning', () => {
  const project = `parallel-overlap-${randomUUID()}`;
  const colliderA = queue.enqueue(project, '[Orbit] Prompt #10 - edit server A');
  const colliderB = queue.enqueue(project, '[Orbit] Prompt #11 - edit server B');
  const disjointPipeline = queue.enqueue(project, '[Orbit] Prompt #12 - edit pipeline');
  const disjointDashboard = queue.enqueue(project, '[Orbit] Prompt #13 - edit dashboard');
  const rows = {
    [colliderA]: { id: colliderA, promptNumber: 10, preflight: { directFiles: ['src/server.js'] } },
    [colliderB]: { id: colliderB, promptNumber: 11, preflight: { directFiles: ['src/server.js'] } },
    [disjointPipeline]: { id: disjointPipeline, promptNumber: 12, preflight: { directFiles: ['src/modules/pipeline.js'] } },
    [disjointDashboard]: { id: disjointDashboard, promptNumber: 13, preflight: { directFiles: ['src/dashboard.html'] } },
  };
  let occupied = 0;
  const capacityAuthority = {
    hasCapacity: () => ({ allowed: occupied < 3, reason: 'live-project-capacity' }),
    reserve: () => { occupied += 1; },
  };

  assert.equal(queue.dequeue(project, { maxParallel: 3, capacityAuthority })?.id, colliderA);
  const collision = decideQueueParallelConflict({
    candidate: rows[colliderB],
    runningRows: [rows[colliderA]],
  });
  assert.equal(collision.blocked, false);
  assert.equal(collision.expectConflict, true);
  assert.equal(queue.dequeue(project, { maxParallel: 3, capacityAuthority })?.id, colliderB);
  assert.equal(queue.dequeue(project, { maxParallel: 3, capacityAuthority })?.id, disjointPipeline);
  assert.equal(queue.dequeue(project, { maxParallel: 3, capacityAuthority }), null);
  assert.equal([colliderA, colliderB, disjointPipeline].filter(id => row(id).status === 'launching').length, 3);
  assert.equal(row(colliderB).status, 'launching');
  assert.equal(row(disjointDashboard).status, 'pending');
});

test('post-claim parallel overlap routes its unprovisioned slot through the shared retirement primitive', async () => {
  const project = `post-claim-overlap-${randomUUID()}`;
  const heldId = queue.enqueue(project, '[Orbit] Prompt #20 - overlapping work');
  const unrelatedId = queue.enqueue(project, '[Orbit] Prompt #21 - unrelated work');
  const claimed = queue.claimPromptForRunner(heldId, { source: 'test-post-claim-overlap' });
  assert.equal(claimed.ok, true);

  const ownership = {
    slug: project,
    queueRowId: heldId,
    runToken: `hold-token-${heldId}`,
    launchAttemptId: row(heldId).launch_attempt_id,
    slotId: 97,
    worktreePath: join(projectsRoot, project, '.worktrees', 'dependency-pool', 'slot-97'),
    runBranch: `run/q${heldId}`,
    canonicalRef: 'refs/heads/master',
    baselineCommit: 'a'.repeat(40),
  };
  const db = queue.getDb();
  ensureRunLifecycleSchema(db);
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
     owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES (?, ?, ?, 'owned', ?, ?, ?, ?, ?, ?)`)
    .run(project, ownership.slotId, ownership.worktreePath, heldId, ownership.runToken,
      process.pid, 'test:claim', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z');
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES (?, ?, 'provisioning', ?, ?, ?, ?, ?)`)
    .run(heldId, project, JSON.stringify(ownership), process.pid, 'test:claim', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z');
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?')
    .run(JSON.stringify({ worktreeRunOwnership: ownership }), heldId);

  assert.equal(queue.setPreLaunchHold(heldId, 'parallel_overlap', 'Waiting: same file.', {
    project,
    launchAttemptId: ownership.launchAttemptId,
  }), true);
  assert.equal(row(heldId).status, 'waiting', 'the overlap protection still defers the row');
  assert.equal(db.prepare('SELECT state FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(project, ownership.slotId).state, 'owned', 'the queue transition does not bypass cleanup safety');
  let retired;
  try {
    retired = await retireUnregisteredRunOwnership({
      db,
      projectRoot: join(projectsRoot, project),
      queueRowId: heldId,
      ownerIsLive: false,
      nullOwnerGraceMs: 0,
      runGit: async (_cwd, args) => args[0] === 'worktree' && args[1] === 'list'
        ? { ok: true, stdout: '', stderr: '' }
        : { ok: true, stdout: '', stderr: '' },
    });
  } catch (error) {
    assert.fail(error?.stack || error?.message || String(error));
  }
  assert.equal(retired.ok, true, JSON.stringify(retired));
  assert.equal(db.prepare('SELECT state, owner_queue_row_id FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(project, ownership.slotId).state, 'available');
  assert.equal(db.prepare('SELECT owner_queue_row_id FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(project, ownership.slotId).owner_queue_row_id, null);
  assert.equal(db.prepare('SELECT state, owner_pid FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(heldId).state, 'cleaned');
  assert.equal(db.prepare('SELECT owner_pid FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(heldId).owner_pid, null);
  assert.equal(metadata(heldId).worktreeRunOwnership, undefined);
  assert.equal(queue.dequeue(project, { maxParallel: 3 })?.id, unrelatedId, 'a disjoint prompt can claim the freed capacity');
});
