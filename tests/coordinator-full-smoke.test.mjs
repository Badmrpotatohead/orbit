// Full coordinator smoke test (#4293).
// Exercises the coordinator queue lifecycle against an isolated Orbit config,
// isolated SQLite DB, and throwaway git repository. No live queue, live repo, or
// LLM provider is touched.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { spawnGit } from './helpers/git.mjs';

import {
  detectCoordinatorMainBranchEscape,
  isSameOrInsidePath,
  validateCoordinatorChildContainment,
} from '../src/coordinator-containment.js';
import {
  completionIdentityForRow,
  safeCoordinatorPromptLabel,
  shouldPersistCompletionQueueRowId,
} from '../src/coordinator-child-identity.js';

const testRoot = join(tmpdir(), `orbit-coordinator-full-smoke-${randomUUID()}`);
const orbitDir = join(testRoot, 'orbit-config');
const projectRoot = join(testRoot, 'project');
const project = `coord-smoke-${randomUUID()}`;

mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;

function runGit(args, cwd = projectRoot) {
  const result = spawnGit(cwd, args, { spawnOpts: { timeout: 60_000 } });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return String(result.stdout || '').trim();
}

function setupTempGitRepo() {
  runGit(['init'], projectRoot);
  runGit(['checkout', '-B', 'master'], projectRoot);
  runGit(['config', 'user.name', 'Orbit Smoke Test'], projectRoot);
  runGit(['config', 'user.email', 'orbit-smoke@example.invalid'], projectRoot);
  writeFileSync(join(projectRoot, 'README.md'), '# coordinator smoke\n', 'utf8');
  runGit(['add', 'README.md'], projectRoot);
  runGit(['commit', '-m', 'Initial smoke fixture'], projectRoot);
}

setupTempGitRepo();

writeFileSync(
  join(orbitDir, 'config.json'),
  JSON.stringify({
    projectsRoot: testRoot,
    projects: {
      [project]: {
        path: projectRoot,
        completion_log: 'COMPLETION_LOG.md',
      },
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
    refresh: { ok: true, refreshed: false, reason: 'coordinator-smoke-test-double', projectRoot },
    repo: { logNums: [], gitNums: [] },
  }),
});

process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

function createPlan(baseCommit) {
  return {
    project,
    title: '[Orbit] Prompt #4293 - Coordinator full smoke-test harness',
    base_commit: baseCommit,
    projectPath: projectRoot,
    shared_context: 'Full coordinator smoke test fixture.',
    warnings: [],
    max_parallel: 2,
    subtasks: [
      {
        title: 'Phase 1A - independent child',
        prompt: 'Write deterministic smoke output A.',
        phase: 1,
        files_touched: ['smoke-a.txt'],
        complexity: 'low',
      },
      {
        title: 'Phase 1B - independent child',
        prompt: 'Write deterministic smoke output B.',
        phase: 1,
        files_touched: ['smoke-b.txt'],
        complexity: 'low',
      },
      {
        title: 'Phase 2 - dependent child',
        prompt: 'Write deterministic smoke output C after phase 1.',
        phase: 2,
        depends_on: [0, 1],
        files_touched: ['smoke-c.txt'],
        complexity: 'low',
      },
      {
        title: 'Phase 3 - retry resume child',
        prompt: 'Write deterministic smoke output D after retry/resume.',
        phase: 3,
        depends_on: [2],
        files_touched: ['smoke-d.txt'],
        complexity: 'low',
      },
    ],
  };
}

function childRows(coordinatorId) {
  return db.prepare(`
    SELECT p.*, s.id AS subtask_id, s.phase, s.title, s.worktree
      FROM prompts p
      JOIN subtasks s ON s.queue_entry_id = p.id
     WHERE p.coordinator_id = ?
       AND p.content NOT LIKE 'COORDINATOR EXECUTION:%'
     ORDER BY p.id ASC
  `).all(coordinatorId);
}

function subtaskRows(coordinatorId) {
  return db.prepare('SELECT * FROM subtasks WHERE coordinator_id = ? ORDER BY phase ASC, id ASC').all(coordinatorId);
}

function childBySubtask(coordinatorId, subtaskId) {
  return db.prepare(`
    SELECT p.*, s.id AS subtask_id, s.phase, s.title, s.worktree
      FROM prompts p
      JOIN subtasks s ON s.queue_entry_id = p.id
     WHERE p.coordinator_id = ? AND s.id = ?
  `).get(coordinatorId, subtaskId);
}

function assertNoCommitOnMain(commitHash, label) {
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], projectRoot);
  assert.match(branch, /^(master|main)$/);
  const contains = spawnGit(projectRoot, ['merge-base', '--is-ancestor', commitHash, branch], {
    spawnOpts: { timeout: 10_000 },
  });
  assert.notEqual(
    contains.status,
    0,
    `${label} landed on ${branch} before coordinator finalization`,
  );
}

function assertChildIdentity(row) {
  assert.ok(row.id >= 7700, `expected q77xx-shaped queue row id, got q${row.id}`);
  assert.notEqual(String(row.prompt_number), String(row.id));
  assert.equal(safeCoordinatorPromptLabel(row, String(row.id)), null);
  assert.equal(shouldPersistCompletionQueueRowId(row), false);
  assert.match(String(row.prompt_number || ''), /^\d+$/);
  const metadata = JSON.parse(row.metadata || '{}');
  const assignment = db.prepare(`
    SELECT assignment_id, canonical_number, authority_node_id, queue_row_id
      FROM prompt_number_assignments WHERE assignment_id = ?
  `).get(metadata.promptNumberAssignmentId);
  assert.ok(assignment, `q${row.id} must have a prompt-number assignment`);
  assert.equal(String(assignment.canonical_number), String(row.prompt_number));
  assert.equal(assignment.queue_row_id, row.id);
  assert.equal(metadata.promptNumberAllocation, 'primary-live-assignment');
  assert.equal(metadata.promptNumberAuthorityNodeId, assignment.authority_node_id);
  assert.deepEqual(completionIdentityForRow(row, String(row.id), { id: row.subtask_id, coordinator_id: row.coordinator_id }), {
    kind: 'prompt',
    label: String(row.prompt_number).toLowerCase(),
  });
}

function assertChildContainment(row) {
  assert.ok(row.cwd_override, `q${row.id} missing cwd_override`);
  assert.ok(row.worktree, `subtask ${row.subtask_id} missing worktree`);
  assert.equal(row.cwd_override, row.worktree);
  assert.ok(isAbsolute(row.cwd_override));
  assert.ok(isSameOrInsidePath(row.cwd_override, join(projectRoot, '.worktrees')));
  assert.ok(!isSameOrInsidePath(projectRoot, row.cwd_override), 'main project root must not be inside child worktree');
  assert.deepEqual(
    validateCoordinatorChildContainment({
      row,
      projectRoot,
      assignedWorktree: row.worktree,
      spawnCwd: row.cwd_override,
      commandText: 'edit smoke-output.txt',
    }).ok,
    true,
  );
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], row.cwd_override);
  assert.equal(/^(main|master)$/.test(branch), false);
  assert.equal(detectCoordinatorMainBranchEscape({ row, branch }).ok, true);
  assert.equal(detectCoordinatorMainBranchEscape({ row, branch: 'master' }).code, 'COORDINATOR_MAIN_BRANCH_COMMIT');
}

function commitChildWork(row, filename, body) {
  assertChildIdentity(row);
  assertChildContainment(row);
  writeFileSync(join(row.cwd_override, filename), `${body}\n`, 'utf8');
  runGit(['add', filename], row.cwd_override);
  runGit(['commit', '-m', `Coordinator smoke subtask ${row.subtask_id}`], row.cwd_override);
  const commitHash = runGit(['rev-parse', 'HEAD'], row.cwd_override);
  assertNoCommitOnMain(commitHash, `subtask ${row.subtask_id}`);
  return commitHash;
}

async function finalizeCompletedChild(row, filename, body) {
  const commitHash = commitChildWork(row, filename, body);
  const finalized = queue.finalizeCoordinatorSubtaskWorktree({
    projectRoot,
    coordinatorId: row.coordinator_id,
    subtaskId: row.subtask_id,
    worktreePath: row.cwd_override,
    title: row.title,
    terminalStatus: 'completed',
  });
  assert.equal(finalized.commitHash, commitHash);
  assert.equal(finalized.mergeError, null);
  assert.equal(finalized.warning, null);
  assert.equal(existsSync(row.cwd_override), false);
  assertNoCommitOnMain(commitHash, `subtask ${row.subtask_id}`);
  assert.equal(queue.updateStatus(row.id, 'completed'), undefined);
  return {
    ...await queue.handleSubtaskQueueCompletion(row.id, 'completed', { commitHash }),
    commitHash,
  };
}

function appendSmokeCompletionLogEntry(logPath, row, commitHash) {
  const identity = completionIdentityForRow(row, String(row.id), { id: row.subtask_id, coordinator_id: row.coordinator_id });
  assert.equal(identity.kind, 'prompt');
  assert.equal(identity.label, String(row.prompt_number).toLowerCase());
  assert.equal(shouldPersistCompletionQueueRowId(row), false);
  const queueRowLine = shouldPersistCompletionQueueRowId(row) ? `\n**Queue Row ID:** q${row.id}` : '';
  const entry = `## PROMPT #${identity.label} — ${row.title}\n**Status:** ✅ Shipped\n**Date:** 2026-06-29T00:00:00.000Z\n**Commit:** ${commitHash}\n**Files changed:** smoke.txt${queueRowLine}\n**Notes:** coordinator child smoke entry\n\n---\n`;
  const existing = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  writeFileSync(logPath, entry + existing, 'utf8');
  return entry;
}

function assertCompletionLogHasRealChildPromptIdsOnly(logPath, expectedLabels) {
  const content = readFileSync(logPath, 'utf8');
  assert.doesNotMatch(content, /\bq77\d+\b/i);
  assert.doesNotMatch(content, /^##\s+PROMPT\s+#77\d+\b/im);
  assert.doesNotMatch(content, /^\*\*Queue Row ID:\*\*\s*q77\d+\b/im);
  const headings = [...content.matchAll(/^## PROMPT #(\d+[a-z]*)\b/gim)].map(match => match[1].toLowerCase()).sort();
  assert.deepEqual(headings, [...expectedLabels].sort());
}

function assertNoGhostRows(coordinatorId) {
  const active = db.prepare(`
    SELECT id, status FROM prompts
     WHERE coordinator_id = ?
       AND status IN ('pending','launching','running','awaiting_input','needs_input','stuck')
  `).all(coordinatorId);
  assert.deepEqual(active, []);
  const runningSubtasks = db.prepare(`
    SELECT id, status FROM subtasks
     WHERE coordinator_id = ?
       AND status NOT IN ('completed','failed','timeout','skipped','cancelled','canceled-by-parent','orphaned_discarded')
  `).all(coordinatorId);
  assert.deepEqual(runningSubtasks, []);
}

function assertMainWorktreeClean() {
  assert.equal(runGit(['status', '--porcelain'], projectRoot), '');
  const normalizeGitPath = (value) => String(value || '').replace(/\\/g, '/');
  const worktreeList = runGit(['worktree', 'list', '--porcelain'], projectRoot)
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .map(line => normalizeGitPath(line.slice('worktree '.length)));
  assert.deepEqual(worktreeList, [normalizeGitPath(projectRoot)]);
}

function seedTerminalCoordinator(status) {
  const created = queue.createCoordinatorWithSubtasks(createPlan(runGit(['rev-parse', 'HEAD'])));
  db.prepare('UPDATE coordinators SET status = ? WHERE id = ?').run(status, created.coordinatorId);
  return created;
}

test('full coordinator smoke lifecycle stays isolated and resumable', async () => {
  const baseCommit = runGit(['rev-parse', 'HEAD']);
  const creditedCommitsByPrompt = new Map();

  // Force incident-shaped q77xx queue row IDs in this isolated DB.
  db.prepare("DELETE FROM sqlite_sequence WHERE name = 'prompts'").run();
  db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES ('prompts', 7763)").run();

  const created = queue.createCoordinatorWithSubtasks(createPlan(baseCommit));
  const { coordinatorId, subtaskIds } = created;
  assert.equal(subtaskIds.length, 4);

  const approval = await queue.approveCoordinatorGate1(coordinatorId, project, '[Orbit] Prompt #4293 - Coordinator full smoke-test harness');
  assert.equal(approval.queueEntryIds.length, 2);

  let rows = childRows(coordinatorId);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.phase), [1, 1]);
  for (const row of rows) assertChildContainment(row);
  for (const row of rows) {
    const zeroDepPrep = queue.prepareCoordinatorSubtaskDependencies({
      projectRoot,
      queueEntryId: row.id,
      worktreePath: row.cwd_override,
    });
    assert.equal(zeroDepPrep.ok, true);
    assert.equal(zeroDepPrep.handled, false);
  }
  assert.equal(new Set(rows.map(row => String(row.prompt_number))).size, 2);
  for (const row of rows) assert.match(String(row.prompt_number), /^\d+$/);
  assert.equal(subtaskRows(coordinatorId).filter(row => row.phase === 2 && row.queue_entry_id).length, 0);

  const firstResult = await finalizeCompletedChild(rows[0], 'smoke-a.txt', 'phase 1 child A');
  creditedCommitsByPrompt.set(String(rows[0].prompt_number), firstResult.commitHash);
  assert.equal(firstResult.phaseComplete, false);
  assert.equal(childRows(coordinatorId).length, 2);

  const secondResult = await finalizeCompletedChild(rows[1], 'smoke-b.txt', 'phase 1 child B');
  creditedCommitsByPrompt.set(String(rows[1].prompt_number), secondResult.commitHash);
  assert.equal(secondResult.phaseComplete, true);
  assert.equal(secondResult.nextPhaseQueued, 2);
  assert.equal(secondResult.queuedIds.length, 1);

  rows = childRows(coordinatorId);
  assert.equal(rows.length, 3);
  const phase2 = rows.find(row => row.phase === 2);
  assert.ok(phase2, 'phase 2 child should queue only after both phase 1 children finish');
  assertChildContainment(phase2);
  const depPrep = queue.prepareCoordinatorSubtaskDependencies({
    projectRoot,
    queueEntryId: phase2.id,
    worktreePath: phase2.cwd_override,
  });
  assert.equal(depPrep.ok, true, depPrep.error || JSON.stringify(depPrep));
  assert.equal(depPrep.handled, true);
  assert.deepEqual(depPrep.mergedParentBranches.sort(), [
    `coord-${coordinatorId}-sub-${rows[0].subtask_id}`,
    `coord-${coordinatorId}-sub-${rows[1].subtask_id}`,
  ].sort());
  assert.equal(readFileSync(join(phase2.cwd_override, 'smoke-a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'phase 1 child A\n');
  assert.equal(readFileSync(join(phase2.cwd_override, 'smoke-b.txt'), 'utf8').replace(/\r\n/g, '\n'), 'phase 1 child B\n');
  const phase2Result = await finalizeCompletedChild(phase2, 'smoke-c.txt', 'phase 2 child C');
  creditedCommitsByPrompt.set(String(phase2.prompt_number), phase2Result.commitHash);
  assert.equal(phase2Result.nextPhaseQueued, 3);
  assert.equal(phase2Result.queuedIds.length, 1);

  let phase3 = childBySubtask(coordinatorId, subtaskIds[3]);
  assert.ok(phase3, 'phase 3 child should queue after phase 2 completion');
  assertChildContainment(phase3);
  const singleDepPrep = queue.prepareCoordinatorSubtaskDependencies({
    projectRoot,
    queueEntryId: phase3.id,
    worktreePath: phase3.cwd_override,
  });
  assert.equal(singleDepPrep.ok, true);
  assert.equal(singleDepPrep.handled, false);

  db.prepare(`
    UPDATE prompts
       SET status = 'failed',
           completed_at = CURRENT_TIMESTAMP,
           error = 'simulated retryable failure'
     WHERE id = ?
  `).run(phase3.id);
  db.prepare(`
    UPDATE subtasks
       SET status = 'failed',
           error_message = 'simulated retryable failure'
     WHERE id = ?
  `).run(phase3.subtask_id);

  const retryOne = await queue.createSubtaskQueueEntry(phase3.subtask_id, project, 'retry phase 3 child once', coordinatorId);
  const retryTwo = await queue.createSubtaskQueueEntry(phase3.subtask_id, project, 'retry phase 3 child once', coordinatorId);
  assert.equal(retryTwo, retryOne);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM prompts WHERE retry_of_queue_id = ?').get(phase3.id).c, 1);
  const replacedPhase3 = db.prepare('SELECT status, prompt_number, replaced_by_queue_id FROM prompts WHERE id = ?').get(phase3.id);
  assert.equal(replacedPhase3.status, 'replaced');
  assert.equal(replacedPhase3.prompt_number, null);
  assert.equal(replacedPhase3.replaced_by_queue_id, retryOne);

  phase3 = childBySubtask(coordinatorId, phase3.subtask_id);
  assert.equal(phase3.id, retryOne);
  assertChildContainment(phase3);
  assert.match(String(phase3.prompt_number || ''), /^\d+$/);
  assert.notEqual(String(phase3.prompt_number), String(phase3.id));
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM prompts WHERE coordinator_id = ? AND prompt_number = ?').get(coordinatorId, phase3.prompt_number).c, 1);

  db.prepare('UPDATE subtasks SET status = ? WHERE id = ?').run('running', phase3.subtask_id);
  const phase3Commit = commitChildWork(phase3, 'smoke-d.txt', 'phase 3 retry child D');
  creditedCommitsByPrompt.set(String(phase3.prompt_number), phase3Commit);
  db.prepare(`
    UPDATE prompts
       SET status = 'launch_failed',
           launch_state = 'terminal',
           completed_at = CURRENT_TIMESTAMP,
           error = 'simulated interruption after git commit before queue completion'
     WHERE id = ?
  `).run(phase3.id);

  const beforeResumePromptCount = db.prepare('SELECT COUNT(*) AS c FROM prompts WHERE coordinator_id = ?').get(coordinatorId).c;
  const resume = await queue.resumeStalledCoordinator(coordinatorId, { projectRoot, minIdleMs: 0 });
  assert.equal(resume.action, 'finalized');
  assert.equal(resume.finalStatus, 'pending_gate2');
  assert.deepEqual(resume.reconciled.map(row => row.subtaskId), [phase3.subtask_id]);
  assert.deepEqual(resume.reconciled.map(row => row.commitHash), [phase3Commit]);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM prompts WHERE coordinator_id = ?').get(coordinatorId).c, beforeResumePromptCount);
  assert.equal(db.prepare('SELECT status, commit_hash FROM subtasks WHERE id = ?').get(phase3.subtask_id).status, 'completed');
  assert.equal(db.prepare('SELECT commit_hash FROM subtasks WHERE id = ?').get(phase3.subtask_id).commit_hash, phase3Commit);
  assertNoCommitOnMain(phase3Commit, `subtask ${phase3.subtask_id}`);

  const creditedRows = db.prepare(`
    SELECT s.id AS subtask_id, s.commit_hash, p.id AS queue_id, p.prompt_number, p.status
      FROM subtasks s
      JOIN prompts p ON p.id = s.queue_entry_id
     WHERE s.coordinator_id = ?
     ORDER BY s.phase ASC, s.id ASC
  `).all(coordinatorId);
  assert.deepEqual(creditedRows.map(row => row.prompt_number), [...creditedCommitsByPrompt.keys()]);
  for (const row of creditedRows) {
    assert.equal(row.status, 'completed');
    assert.equal(row.commit_hash, creditedCommitsByPrompt.get(row.prompt_number));
    assert.notEqual(String(row.prompt_number), String(row.queue_id));
  }
  const duplicateLabels = db.prepare(`
    SELECT prompt_number, COUNT(*) AS c
      FROM prompts
     WHERE coordinator_id = ?
       AND prompt_number IS NOT NULL
     GROUP BY prompt_number
    HAVING COUNT(*) > 1
  `).all(coordinatorId);
  assert.deepEqual(duplicateLabels, []);

  const smokeLogPath = join(orbitDir, 'COMPLETION_LOG.archive.md');
  for (const row of creditedRows) {
    appendSmokeCompletionLogEntry(smokeLogPath, {
      ...row,
      id: row.queue_id,
      coordinator_id: coordinatorId,
      title: db.prepare('SELECT title FROM subtasks WHERE id = ?').get(row.subtask_id).title,
    }, row.commit_hash);
  }
  assertCompletionLogHasRealChildPromptIdsOnly(smokeLogPath, creditedRows.map(row => row.prompt_number));

  const integration = queue.ensureCoordinatorIntegrationBranch(projectRoot, coordinatorId);
  assert.equal(integration.ok, true);
  assert.equal(integration.integrationBranch, `feature/coordinator-${coordinatorId}`);
  assertNoCommitOnMain(phase3Commit, `subtask ${phase3.subtask_id}`);

  assert.equal(db.prepare('SELECT status FROM coordinators WHERE id = ?').get(coordinatorId).status, 'pending_gate2');
  assertNoGhostRows(coordinatorId);
  queue.cleanupCoordinatorWorktrees(projectRoot, coordinatorId, { deleteBranches: true });
  assertMainWorktreeClean();
});

test('coordinator smoke covers terminal relaunch, malformed child, and FK-safe clearing', async () => {
  for (const status of ['cancelled', 'failed', 'partial', 'blocked_by_failed_subtask', 'merged']) {
    const created = seedTerminalCoordinator(status);
    await assert.rejects(
      queue.createSubtaskQueueEntry(created.subtaskIds[0], project, 'must not launch', created.coordinatorId),
      (err) => {
        assert.equal(err.code, 'COORDINATOR_TERMINAL');
        return true;
      },
      `terminal coordinator status ${status} must not launch children`,
    );
  }

  const malformed = seedTerminalCoordinator('executing');
  const malformedPrompt = db.prepare(`
    INSERT INTO prompts (project, content, status, coordinator_id)
    VALUES (?, 'complexity: low\nmalformed child without subtask linkage', 'pending', ?)
  `).run(project, malformed.coordinatorId);
  const malformedRow = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(malformedPrompt.lastInsertRowid));
  const launchGuard = queue.assertCoordinatorChildLaunchable(malformedRow);
  assert.equal(launchGuard.ok, false);
  assert.equal(launchGuard.code, 'MISSING_COORDINATOR_METADATA');
  queue.blockCoordinatorChildLaunch(malformedRow, 'orphaned', 'malformed child smoke test');
  const malformedAfter = db.prepare('SELECT status, prompt_number FROM prompts WHERE id = ?').get(malformedRow.id);
  assert.equal(malformedAfter.status, 'orphaned');
  assert.equal(malformedAfter.prompt_number, null);

  const clearable = seedTerminalCoordinator('executing');
  const linked = db.prepare(`
    INSERT INTO prompts (project, content, status, coordinator_id)
    VALUES (?, 'complexity: low\nlinked failed child', 'failed', ?)
  `).run(project, clearable.coordinatorId);
  const linkedPromptId = Number(linked.lastInsertRowid);
  db.prepare(`
    UPDATE subtasks
       SET status = 'failed',
           queue_entry_id = ?
     WHERE id = ?
  `).run(linkedPromptId, clearable.subtaskIds[0]);

  assert.doesNotThrow(() => queue.clearAllFailed());
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(linkedPromptId).status, 'cleared_error');
});
