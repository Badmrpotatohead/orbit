import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnGit } from './helpers/git.mjs';

const testRoot = join(tmpdir(), `orbit-subtask-settlement-address-${randomUUID()}`);
const configDir = join(testRoot, 'config');
const projectRoot = join(testRoot, 'project');
const project = `subtask-settlement-${randomUUID()}`;

mkdirSync(configDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
delete process.env.ORBIT_QUEUE_ROW_ID;
delete process.env.ORBIT_PROMPT_NUMBER;
process.env.ORBIT_CONFIG_DIR = configDir;
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } },
}, null, 2));

function git(args) {
  const result = spawnGit(projectRoot, args, { spawnOpts: { timeout: 30_000 } });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return String(result.stdout || '').trim();
}

git(['init']);
git(['checkout', '-B', 'master']);
git(['config', 'user.name', 'Orbit Settlement Test']);
git(['config', 'user.email', 'orbit-settlement@example.invalid']);
writeFileSync(join(projectRoot, 'README.md'), '# fixture\n');
git(['add', 'README.md']);
git(['commit', '-m', 'Initial fixture']);
const baseCommit = git(['rev-parse', 'HEAD']);

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

function insertAttempt(queueRowId, launchAttemptId) {
  db.prepare(`
    INSERT INTO prompt_launch_attempts (
      queue_row_id, launch_attempt_id, state, owner_boot_id, claimed_at, last_transition_at
    ) VALUES (?, ?, 'claimed', 'test-boot', '2026-08-30T00:00:00.000Z', '2026-08-30T00:00:00.000Z')
  `).run(queueRowId, launchAttemptId);
}

test('same-row settlement refuses evidence from a different launch attempt', async () => {
  const coordinatorId = Number(db.prepare(`
    INSERT INTO coordinators (project, title, status, base_commit)
    VALUES (?, 'attempt mismatch fixture', 'running', ?)
  `).run(project, baseCommit).lastInsertRowid);
  const queueRowId = Number(db.prepare(`
    INSERT INTO prompts (
      project, content, status, coordinator_id, launch_state, launch_attempt_id
    ) VALUES (?, '[Orbit] attempt mismatch child', 'running', ?, 'accepted', 'launch-current-6824')
  `).run(project, coordinatorId).lastInsertRowid);
  const subtaskId = Number(db.prepare(`
    INSERT INTO subtasks (coordinator_id, title, prompt, phase, status, queue_entry_id)
    VALUES (?, 'attempt mismatch child', 'attempt mismatch child', 1, 'running', ?)
  `).run(coordinatorId, queueRowId).lastInsertRowid);

  const result = await queue.handleSubtaskQueueCompletion(queueRowId, 'completed', {
    commitHash: 'abc1234',
    launchAttemptId: 'launch-stale-6824',
  });

  assert.equal(result.refused, true);
  assert.equal(result.reason, 'subtask-settlement-launch-attempt-mismatch');
  assert.equal(db.prepare('SELECT status, commit_hash FROM subtasks WHERE id = ?').get(subtaskId).status, 'running');
  const audit = db.prepare(`
    SELECT details FROM coordinator_state_audit
     WHERE coordinator_id = ? AND source = 'handleSubtaskQueueCompletion'
     ORDER BY id DESC LIMIT 1
  `).get(coordinatorId);
  const details = JSON.parse(audit.details);
  assert.equal(details.originQueueRowId, queueRowId);
  assert.equal(details.currentQueueRowId, queueRowId);
  assert.equal(details.originLaunchAttemptId, 'launch-stale-6824');
  assert.equal(details.currentLaunchAttemptId, 'launch-current-6824');
});

test('predecessor subtask evidence is refused after replacement and the replacement still registers', async () => {
  const coordinatorId = Number(db.prepare(`
    INSERT INTO coordinators (project, title, status, base_commit)
    VALUES (?, 'addressed settlement fixture', 'running', ?)
  `).run(project, baseCommit).lastInsertRowid);
  const originAttemptId = 'launch-origin-6824';
  const replacementAttemptId = 'launch-replacement-6824';
  const originQueueRowId = Number(db.prepare(`
    INSERT INTO prompts (
      project, content, status, coordinator_id, launch_state, launch_attempt_id
    ) VALUES (?, '[Orbit] predecessor subtask', 'partial', ?, 'terminal', ?)
  `).run(project, coordinatorId, originAttemptId).lastInsertRowid);
  insertAttempt(originQueueRowId, originAttemptId);

  const subtaskId = Number(db.prepare(`
    INSERT INTO subtasks (
      coordinator_id, title, prompt, phase, status, queue_entry_id
    ) VALUES (?, 'addressed child', 'produce child evidence', 1, 'running', ?)
  `).run(coordinatorId, originQueueRowId).lastInsertRowid);

  const branch = queue.coordinatorSubtaskBranch(coordinatorId, subtaskId);
  git(['checkout', '-b', branch, baseCommit]);
  writeFileSync(join(projectRoot, 'child-output.txt'), 'evidence from predecessor\n');
  git(['add', 'child-output.txt']);
  git(['commit', '-m', 'Produce predecessor evidence']);
  const childCommit = git(['rev-parse', 'HEAD']);
  git(['checkout', 'master']);

  db.prepare(`
    INSERT INTO prompt_run_commits (
      queue_row_id, project, commit_hash, commit_sequence, run_branch,
      baseline_commit, run_token, launch_attempt_id, record_source
    ) VALUES (?, ?, ?, 1, ?, ?, 'run-origin-6824', ?, 'test')
  `).run(originQueueRowId, project, childCommit, branch, baseCommit, originAttemptId);

  const replacementQueueRowId = Number(db.prepare(`
    INSERT INTO prompts (
      project, content, status, coordinator_id, launch_state, launch_attempt_id,
      retry_of_queue_id
    ) VALUES (?, '[Orbit] replacement subtask', 'launching', ?, 'claimed', ?, ?)
  `).run(project, coordinatorId, replacementAttemptId, originQueueRowId).lastInsertRowid);
  insertAttempt(replacementQueueRowId, replacementAttemptId);
  db.prepare('UPDATE prompts SET replaced_by_queue_id = ? WHERE id = ?')
    .run(replacementQueueRowId, originQueueRowId);
  db.prepare('UPDATE subtasks SET queue_entry_id = ?, status = ? WHERE id = ?')
    .run(replacementQueueRowId, 'running', subtaskId);

  const closeSettlement = await queue.handleSubtaskQueueCompletion(originQueueRowId, 'completed', {
    commitHash: childCommit,
    launchAttemptId: originAttemptId,
  });
  assert.equal(closeSettlement.refused, true);
  assert.equal(closeSettlement.reason, 'subtask-settlement-cross-row-refused');

  const reconciliation = await queue.reconcileCoordinatorSubtasksFromGit(coordinatorId, projectRoot);
  assert.equal(reconciliation.reconciled.length, 0);
  assert.match(reconciliation.errors[0]?.error || '', /subtask settlement refused/);

  const replacementBeforeRegistration = db.prepare('SELECT status, verdict, launch_attempt_id FROM prompts WHERE id = ?')
    .get(replacementQueueRowId);
  assert.equal(replacementBeforeRegistration.status, 'launching');
  assert.equal(replacementBeforeRegistration.verdict, null);
  assert.equal(replacementBeforeRegistration.launch_attempt_id, replacementAttemptId);
  assert.equal(db.prepare('SELECT status, queue_entry_id, commit_hash FROM subtasks WHERE id = ?').get(subtaskId).queue_entry_id, replacementQueueRowId);
  assert.equal(db.prepare('SELECT status, queue_entry_id, commit_hash FROM subtasks WHERE id = ?').get(subtaskId).commit_hash, null);

  const registered = queue.markLaunchRunning(replacementQueueRowId, {
    pid: process.pid,
    sessionId: 'replacement-session-6824',
    cwd: projectRoot,
    runner: 'codex',
    launchAttemptId: replacementAttemptId,
  });
  assert.equal(registered, true);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(replacementQueueRowId).status, 'running');

  const logDir = join(projectRoot, '.orbit', 'tmp');
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, `${replacementQueueRowId}.log`);
  writeFileSync(logPath, 'replacement process registered\n');
  assert.ok(statSync(logPath).size > 0);

  const refusals = db.prepare(`
    SELECT source, details FROM coordinator_state_audit
     WHERE coordinator_id = ?
       AND source IN ('handleSubtaskQueueCompletion', 'reconcileCoordinatorSubtasksFromGit')
     ORDER BY id
  `).all(coordinatorId);
  assert.equal(refusals.length, 2);
  for (const refusal of refusals) {
    const details = JSON.parse(refusal.details);
    assert.equal(details.originQueueRowId, originQueueRowId);
    assert.equal(details.currentQueueRowId, replacementQueueRowId);
    assert.equal(details.originLaunchAttemptId, originAttemptId);
    assert.equal(details.targetLaunchAttemptId, originAttemptId);
    assert.equal(details.currentLaunchAttemptId, replacementAttemptId);
  }
});
