// #4354 — Coordinator short-circuit must NOT bypass Gate 1 approval.
//
// The runner's "coordinator short-circuit" (src/server.js) detects a
// `coordinator: true` prompt with parseable phases/subtasks and creates the
// coordinator directly, skipping the unreliable LLM decomposition round-trip.
// It previously called createAndApproveCoordinatorFromPrompt(), which ran
// approveCoordinatorGate1() in the same transaction and auto-approved the
// coordinator — bypassing human Gate 1 approval entirely.
//
// The fix swaps that call for createCoordinatorWithSubtasks(), which leaves the
// coordinator in pending_gate1 with ZERO children queued until an explicit
// Gate 1 approval. These tests pin that behavioral contract against an isolated
// SQLite DB + throwaway git repo. No live queue, runner, or LLM is touched.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { spawnGit } from './helpers/git.mjs';

const testRoot = join(tmpdir(), `orbit-coord-shortcircuit-${randomUUID()}`);
const orbitDir = join(testRoot, 'orbit-config');
const projectRoot = join(testRoot, 'project');
const emptyHooksDir = join(testRoot, 'empty-hooks');
const project = `coord-sc-${randomUUID()}`;

mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
mkdirSync(emptyHooksDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;
const { resolvePromptPreconditionDependencies } = await import('../src/coordinator-advisor.js');

function runGit(args, cwd = projectRoot) {
  const result = spawnGit(cwd, ['-c', `core.hooksPath=${emptyHooksDir}`, ...args], { spawnOpts: { timeout: 60_000 } });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return String(result.stdout || '').trim();
}

runGit(['init'], projectRoot);
runGit(['checkout', '-B', 'master'], projectRoot);
runGit(['config', 'user.name', 'Orbit SC Test'], projectRoot);
runGit(['config', 'user.email', 'orbit-sc@example.invalid'], projectRoot);
writeFileSync(join(projectRoot, 'README.md'), '# coordinator short-circuit\n', 'utf8');
runGit(['add', 'README.md'], projectRoot);
runGit(['commit', '-m', 'Initial short-circuit fixture'], projectRoot);

writeFileSync(
  join(orbitDir, 'config.json'),
  JSON.stringify({
    projectsRoot: testRoot,
    projects: {
      [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' },
    },
  }, null, 2),
  'utf8',
);

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
queue.configurePromptNumberAssignments({
  localNodeId: 'local-only',
  authorityNodeId: 'local-only',
  authorityReady: true,
  inspectAuthorityEvidence: async () => ({
    ok: true,
    refresh: { ok: true, refreshed: false, reason: 'short-circuit-test-double', projectRoot },
    repo: { logNums: [], gitNums: [] },
  }),
});

process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

// A plan shaped like the output of parseCoordinatorPrompt(): two phase-1
// subtasks and one phase-2 subtask. This is exactly the object the runner's
// short-circuit hands to createCoordinatorWithSubtasks().
// `num` seeds the title's prompt number so child prompt_numbers (derived from
// it) stay unique per coordinator within this shared project DB.
function makePlan(num = 4354) {
  return {
    project,
    title: `[Orbit] Prompt #${num} — short-circuit Gate 1 fixture`,
    base_commit: runGit(['rev-parse', 'HEAD']),
    projectPath: projectRoot,
    shared_context: '',
    warnings: [],
    subtasks: [
      { title: 'Phase 1A', prompt: 'do A', phase: 1, files_touched: [], depends_on: [] },
      { title: 'Phase 1B', prompt: 'do B', phase: 1, files_touched: [], depends_on: [] },
      { title: 'Phase 2',  prompt: 'do C', phase: 2, files_touched: [], depends_on: [] },
    ],
  };
}

// Count real child queue rows for a coordinator (excludes the COORDINATOR
// EXECUTION container, which is never created at pending_gate1).
function childQueueRowCount(coordinatorId) {
  return db.prepare(`
    SELECT COUNT(*) AS c FROM prompts
     WHERE coordinator_id = ?
       AND content NOT LIKE 'COORDINATOR EXECUTION:%'
  `).get(coordinatorId).c;
}

function queuedSubtaskCount(coordinatorId) {
  return db.prepare(
    'SELECT COUNT(*) AS c FROM subtasks WHERE coordinator_id = ? AND queue_entry_id IS NOT NULL',
  ).get(coordinatorId).c;
}

test('short-circuit create leaves coordinator pending_gate1 with zero children queued until Gate 1', () => {
  const spawnerId = queue.enqueue(
    project,
    '[Orbit] Prompt #51420 — coordinator spawner fixture\ncoordinator: true\ncomplexity: high',
    { existingMarker: 'preserved' },
    'running',
  );
  // This is the call the fixed runner short-circuit makes.
  const created = queue.createCoordinatorWithSubtasks(makePlan());
  const { coordinatorId, subtaskIds } = created;
  assert.equal(subtaskIds.length, 3);
  queue.linkCoordinatorSpawnerAndRetire(spawnerId, coordinatorId);

  const spawner = queue.getById(spawnerId);
  const spawnerMetadata = typeof spawner.metadata === 'string' ? JSON.parse(spawner.metadata) : spawner.metadata;
  assert.equal(spawner.status, 'superseded', 'originating row becomes terminal history');
  assert.ok(spawner.completed_at, 'originating row records terminal completion time');
  assert.equal(spawner.coordinator_id, null, 'spawner must never carry the child-only coordinator_id');
  assert.equal(spawnerMetadata.existingMarker, 'preserved', 'atomic linkage preserves existing metadata');
  assert.deepEqual(
    {
      role: spawnerMetadata.coordinatorLaunch.role,
      coordinatorId: spawnerMetadata.coordinatorLaunch.coordinatorId,
    },
    { role: 'spawner', coordinatorId },
  );
  assert.ok(Number.isFinite(Date.parse(spawnerMetadata.coordinatorLaunch.createdAt)), 'spawner createdAt is ISO-compatible');

  // Coordinator awaits human approval, not auto-approved.
  assert.equal(
    db.prepare('SELECT status FROM coordinators WHERE id = ?').get(coordinatorId).status,
    'pending_gate1',
  );

  // FAILURE CONDITION guard: zero child queue rows and zero linked subtasks
  // exist before Gate 1 — i.e. nothing has been queued or spawned.
  assert.equal(childQueueRowCount(coordinatorId), 0, 'no child queue rows before Gate 1');
  assert.equal(queuedSubtaskCount(coordinatorId), 0, 'no subtasks linked to a queue entry before Gate 1');
  assert.deepEqual(queue.getCoordinatorActiveChildren(coordinatorId), [], 'spawner is excluded from active child queries');

  const cancelSummary = queue.cancelCoordinatorCascade(coordinatorId, { reason: 'isolation regression' });
  assert.deepEqual(cancelSummary.cancelled, [], 'spawner is excluded from child cancellation targets');
  assert.deepEqual(cancelSummary.cancelRequested, [], 'spawner never receives a child process cancel signal');
  assert.equal(queue.getById(spawnerId).status, 'superseded', 'parent cancel leaves spawner row untouched');
});

test('explicit Gate 1 approval queues phase 1 subtasks exactly once', async () => {
  const created = queue.createCoordinatorWithSubtasks(makePlan(43541));
  const { coordinatorId } = created;

  // Precondition: nothing queued yet.
  assert.equal(childQueueRowCount(coordinatorId), 0);

  // Normal approval path (same call the POST /coordinators/:id/approve-gate1
  // route uses).
  const approval = await queue.approveCoordinatorGate1(coordinatorId, project, 'short-circuit fixture');

  // Exactly the two phase-1 subtasks are queued — not zero, not duplicated,
  // and phase 2 stays un-queued.
  assert.equal(approval.queueEntryIds.length, 2, 'exactly the two phase-1 subtasks queue');
  assert.equal(childQueueRowCount(coordinatorId), 2, 'exactly two child queue rows after approval');
  assert.equal(queuedSubtaskCount(coordinatorId), 2, 'exactly two subtasks linked to queue entries');
  assert.equal(
    db.prepare('SELECT status FROM coordinators WHERE id = ?').get(coordinatorId).status,
    'executing',
  );
  const phase2Queued = db.prepare(
    'SELECT COUNT(*) AS c FROM subtasks WHERE coordinator_id = ? AND phase = 2 AND queue_entry_id IS NOT NULL',
  ).get(coordinatorId).c;
  assert.equal(phase2Queued, 0, 'phase 2 subtask must not be queued at Gate 1');
});

test('a resolved same-phase precondition keeps its dependent subtask undispatched', async () => {
  const plan = makePlan(6829);
  plan.subtasks = [
    {
      title: 'Measure acoustic baseline',
      prompt: 'Measure and record the acoustic baseline.',
      phase: 1,
      files_touched: [],
      depends_on: [],
    },
    {
      title: 'Apply acoustic follow-up',
      prompt: 'Proceed only after Subtask 1 passes every acoustic gate.',
      phase: 1,
      files_touched: [],
      depends_on: [],
    },
  ];

  resolvePromptPreconditionDependencies(plan.subtasks);
  const created = queue.createCoordinatorWithSubtasks(plan);
  const approval = await queue.approveCoordinatorGate1(created.coordinatorId, project, 'precondition dispatch fixture');
  const rows = db.prepare(
    'SELECT id, queue_entry_id, depends_on FROM subtasks WHERE coordinator_id = ? ORDER BY id ASC',
  ).all(created.coordinatorId);

  assert.equal(approval.queueEntryIds.length, 1, 'only the dependency-free subtask dispatches');
  assert.ok(rows[0].queue_entry_id, 'the prerequisite is queued');
  assert.equal(rows[1].queue_entry_id, null, 'the dependent subtask remains undispatched');
  assert.deepEqual(JSON.parse(rows[1].depends_on), [rows[0].id], 'the plan index is stored as the prerequisite subtask id');
});

test('createAndApproveCoordinatorFromPrompt (the removed short-circuit call) still auto-approves', async () => {
  // Pin the contract that distinguishes the two helpers: the auto-approving
  // helper is intentionally left untouched (the LLM-drafted decompose flow does
  // not use it either — it uses createCoordinatorWithSubtasks + the approve-gate1
  // route — so the non-short-circuit approval flow is unchanged). The bug was
  // that the short-circuit reached for THIS helper, which immediately queues
  // children and flips the coordinator to executing without human approval.
  const created = await queue.createAndApproveCoordinatorFromPrompt(makePlan(43542));
  const { coordinatorId } = created;
  assert.equal(
    db.prepare('SELECT status FROM coordinators WHERE id = ?').get(coordinatorId).status,
    'executing',
    'auto-approve helper flips straight to executing',
  );
  assert.equal(childQueueRowCount(coordinatorId), 2, 'auto-approve helper queues phase 1 children immediately');
});
