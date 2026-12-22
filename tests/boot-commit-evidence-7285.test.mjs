import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import policy from '../src/modules/pipeline-action-policy.cjs';
import { queueIntegrationOwnershipSql, queueAllPromptProjectionSql } from '../src/queue-all-row-schema.js';

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'boot-evidence-7285-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ projectsRoot: root }));
const queue = await import('../src/queue.js');
const isolation = await import('../src/worktree-run-isolation.js');
const { integrateIsolatedRun } = await import('../src/worktree-run-integration.js');
const { createQueueAllDbReader } = await import('../src/queue-all-worker-db.js');
const { buildQueueAllPayload, createQueueAllRowBuildToken } = await import('../src/queue-all-builder.js');
await queue.initQueue();
const db = queue.getDb();
after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });

function git(cwd, args) {
  const env = { ...process.env };
  delete env.GIT_INDEX_FILE;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function eligibility(row, projectAvailable = true) {
  const owned = db.prepare(`SELECT ${queueIntegrationOwnershipSql()} AS owned FROM prompts WHERE id = ?`).get(row.id);
  return policy.evaluateIntegrationEligibility({ ...row, integrationProjectAvailable: projectAvailable, hasIntegrationOwnership: Boolean(owned?.owned) });
}

test('boot fails a gone runner, preserves exact commit evidence, and integration succeeds', async () => {
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(repo, 'work.txt'), 'base\n');
  git(repo, ['add', 'work.txt']);
  git(repo, ['commit', '-m', 'base']);
  const baseline = git(repo, ['rev-parse', 'HEAD']);
  const id = queue.enqueue('fixture', '[Orbit] Prompt #7285 — evidence fixture\ncomplexity: low', null, 'pending');
  isolation.makeIsolationClaimHook({ slug: 'fixture', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline })(db, id);
  const ownership = isolation.getRunLifecycle(db, id).ownership;
  isolation.provisionRunWorktree({ db, projectRoot: repo, ownership });
  isolation.transitionRunLifecycle(db, id, 'running');
  writeFileSync(join(ownership.worktreePath, 'work.txt'), 'real task work\n');
  git(ownership.worktreePath, ['add', 'work.txt']);
  git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #7285 — task work']);
  const hash = git(ownership.worktreePath, ['rev-parse', 'HEAD']);
  db.prepare(`UPDATE prompts SET status='running', run_commit_hash=?, commit_verified_hash=?,
    started_at='2000-01-01', updated_at='2000-01-01', last_stream_activity_at='2000-01-01' WHERE id=?`).run(hash, hash, id);
  db.prepare(`INSERT INTO prompt_commit_ownership(project,commit_hash,queue_row_id,root_queue_row_id,ownership_source,is_task_commit)
    VALUES ('fixture',?,?,?,'recorded-post-commit',1)`).run(hash, id, id);
  const before = db.prepare('SELECT * FROM prompt_commit_ownership WHERE queue_row_id=?').get(id);
  const reconciliation = { adopted: [], protected: [], dead: [{ queueRowId: id, reason: 'pid-absent' }] };
  queue.resetAllRunningOnStartup({ warn: () => {}, startupRunnerReconciliation: reconciliation });
  queue.resetStuck({ startupRunnerReconciliation: reconciliation });
  const row = queue.getById(id);
  assert.equal(row.status, 'failed');
  assert.equal(row.run_commit_hash, hash);
  assert.equal(row.commit_verified_hash, hash);
  assert.deepEqual(db.prepare('SELECT * FROM prompt_commit_ownership WHERE queue_row_id=?').get(id), before);
  assert.equal(eligibility(row).allowed, true);
  const outcome = await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: id, attributedCommit: hash, promptNumber: 7285, cleanupBranch: false });
  assert.ok(['integrated', 'already-done'].includes(outcome.state), JSON.stringify(outcome));
  assert.equal(git(repo, ['show', 'master:work.txt']), 'real task work');
});

test('each integration refusal identifies the failed condition; cards use the same gate', () => {
  const valid = { runCommitHash: 'a'.repeat(40), commitVerifiedHash: 'A'.repeat(40), hasIntegrationOwnership: true, integrationProjectAvailable: true };
  for (const [patch, reason] of [
    [{ integrationProjectAvailable: false }, /configured path/],
    [{ runCommitHash: null }, /Missing run_commit_hash/],
    [{ commitVerifiedHash: null }, /Missing commit_verified_hash/],
    [{ commitVerifiedHash: 'b'.repeat(40) }, /does not match/],
    [{ hasIntegrationOwnership: false }, /Missing task commit ownership/],
    [{ integratedCommitHash: 'c'.repeat(40) }, /already has an integrated commit/],
  ]) {
    const item = { ...valid, ...patch, id: 1, queueRowId: 1, status: 'failed' };
    const result = policy.evaluateIntegrationEligibility(item);
    assert.equal(result.allowed, false);
    assert.match(result.disabledReason, reason);
    assert.deepEqual(policy.evaluatePipelineAction('integrate', item), result);
  }
  const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  assert.match(source, /const integrateBtn = integratePolicy.allowed && item.queueRowId/);
  assert.match(source, /if \(action === 'integrate' && !actionPolicy.allowed\) return ''/);
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /_queueRecoveryDecline\('integrate', row, eligibility.disabledReason\)/);
});

test('projection requires exact row task ownership, never lineage-only ownership', () => {
  const id = queue.enqueue('fixture', '[Orbit] Prompt #7285 — missing evidence fixture', null, 'pending');
  const hash = 'd'.repeat(40);
  db.prepare('UPDATE prompts SET run_commit_hash=?, commit_verified_hash=? WHERE id=?').run(hash, hash, id);
  assert.equal(eligibility(queue.getById(id)).allowed, false);
  db.prepare(`INSERT INTO prompt_commit_ownership(project,commit_hash,queue_row_id,root_queue_row_id,ownership_source,is_task_commit)
    VALUES ('fixture',?,?,?,'test',1)`).run(hash, id - 1, id);
  assert.equal(eligibility(queue.getById(id)).allowed, false);
  db.prepare('UPDATE prompt_commit_ownership SET queue_row_id=?, is_task_commit=0 WHERE commit_hash=?').run(id, hash);
  assert.equal(eligibility(queue.getById(id)).allowed, false);
  db.prepare('UPDATE prompt_commit_ownership SET is_task_commit=1 WHERE commit_hash=?').run(hash);
  const projected = db.prepare(`SELECT ${queueAllPromptProjectionSql()} FROM prompts WHERE id=?`).get(id);
  assert.equal(projected.run_commit_hash, hash);
  assert.equal(projected.has_integration_ownership, 1);
  assert.equal(eligibility(projected).allowed, true);
  const reader = createQueueAllDbReader(db);
  const config = { projects: { fixture: { path: root } } };
  const payload = buildQueueAllPayload({ dbReader: reader, config, params: { showAll: true } });
  const item = JSON.parse(payload.body).items.find(item => item.queueRowId === id);
  assert.ok(item, 'queue payload contains the row');
  assert.equal(item.hasIntegrationOwnership, true);
  assert.equal(item.integrationProjectAvailable, true);
  assert.equal(policy.evaluateIntegrationEligibility(item).allowed, true);
  assert.notEqual(createQueueAllRowBuildToken(projected), createQueueAllRowBuildToken({ ...projected, has_integration_ownership: 0 }));
});
