import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const fixtureRoot = resolve('.orbit', 'tmp', `supersede-disposition-6043-${randomUUID()}`);
const repositoryRoot = join(fixtureRoot, 'project');
const configDir = join(fixtureRoot, 'config');
mkdirSync(repositoryRoot, { recursive: true });
mkdirSync(configDir, { recursive: true });
writeFileSync(join(repositoryRoot, 'seed.txt'), 'seed\n');
execFileSync('git', ['init'], { cwd: repositoryRoot, stdio: 'pipe' });
execFileSync('git', ['config', 'user.email', 'orbit-test@example.invalid'], { cwd: repositoryRoot, stdio: 'pipe' });
execFileSync('git', ['config', 'user.name', 'Orbit Test'], { cwd: repositoryRoot, stdio: 'pipe' });
execFileSync('git', ['add', 'seed.txt'], { cwd: repositoryRoot, stdio: 'pipe' });
execFileSync('git', ['commit', '-m', 'fixture'], { cwd: repositoryRoot, stdio: 'pipe' });
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: fixtureRoot,
  projects: { fixture: { path: repositoryRoot, completion_log: 'COMPLETION_LOG.md' } },
}));
process.env.ORBIT_CONFIG_DIR = configDir;

const queue = await import('../src/queue.js');
const disposition = await import('../src/supersede-disposition.js');
const { ensureRunLifecycleSchema } = await import('../src/worktree-run-isolation.js');
const { ensureAntigravityIsolationSchema } = await import('../src/antigravity-isolation.js');
const { ensureIntegrationTransactionSchema } = await import('../src/worktree-run-integration.js');
const { ensureCompletionProjectionIncrementalSchema } = await import('../src/completion-projection-incremental.js');
const launchAttempts = await import('../src/launch-attempt-settlement.js');

await queue.initQueue();
const db = queue.getDb();
ensureRunLifecycleSchema(db);
ensureAntigravityIsolationSchema(db);
ensureIntegrationTransactionSchema(db);
ensureCompletionProjectionIncrementalSchema(db);

test.after(() => {
  try { db.close(); } catch { /* fixture cleanup */ }
  rmSync(fixtureRoot, { recursive: true, force: true });
});

function failedRow(label, metadata = null) {
  return queue.enqueue(
    'fixture',
    `[Orbit] Prompt #6043 — ${label}\ncomplexity: high\n\n## Task\n${label}`,
    metadata,
    'failed',
  );
}

const deadOwner = async () => 'dead';
const noPhysicalMutation = async () => ({ ok: true, mutation: 'test-idempotent-noop' });

test('schema-driven ownership guard accepts the declared schema and rejects a planted FK column', () => {
  assert.ok(disposition.SUPERSEDE_OWNERSHIP_REGISTRY.some(item => item.table === 'prompt_run_commits' && item.column === 'queue_row_id'));
  assert.equal(disposition.assertSupersedeDispositionRegistryComplete(db).ok, true);
  assert.match(disposition.SUPERSEDE_LOCK_RULES.git_index_lock, /Never delete/);
  assert.match(disposition.SUPERSEDE_LOCK_RULES.git_ref_lock, /Never delete/);
  db.exec(`
    CREATE TABLE fake_undeclared_prompt_owner (
      id INTEGER PRIMARY KEY,
      surprise_reference INTEGER REFERENCES prompts(id)
    )
  `);
  assert.throws(
    () => disposition.assertSupersedeDispositionRegistryComplete(db),
    /SUPERSEDE_DISPOSITION_REGISTRY_INCOMPLETE:fake_undeclared_prompt_owner\.surprise_reference/,
  );
  db.exec('DROP TABLE fake_undeclared_prompt_owner');
});

test('crashes at every disposition boundary resume without creating a child early', async () => {
  const crashStates = [
    'planned',
    'physical_applying',
    'physical_action_completed_before_record',
    'physical_action_applied',
    'physical_applied',
    'committed',
  ];
  for (const crashState of crashStates) {
    const parentId = failedRow(`crash ${crashState}`);
    let injected = false;
    await assert.rejects(
      queue.supersedeWithDisposition(parentId, {
        projectRoot: repositoryRoot,
        verifyOwner: deadOwner,
        physicalActionExecutor: noPhysicalMutation,
        crashInjector(state) {
          if (!injected && state === crashState) {
            injected = true;
            throw new Error(`crash:${state}`);
          }
        },
      }),
      new RegExp(`crash:${crashState}`),
    );
    const operation = db.prepare(`
      SELECT * FROM supersede_disposition_operations WHERE parent_queue_row_id=? ORDER BY created_at DESC LIMIT 1
    `).get(parentId);
    assert.ok(operation, crashState);
    const childBeforeRecovery = db.prepare('SELECT id FROM prompts WHERE parent_queue_row_id=?').get(parentId);
    if (crashState !== 'committed') assert.equal(childBeforeRecovery, undefined, `${crashState}: no child before final commit`);
    if (crashState === 'committed') {
      assert.equal(operation.state, 'committed');
      assert.ok(childBeforeRecovery);
      continue;
    }
    const recovery = await queue.recoverIncompleteSupersedeDispositions({
      projectRoots: { fixture: repositoryRoot },
      verifyOwner: deadOwner,
      physicalActionExecutor: noPhysicalMutation,
    });
    assert.equal(recovery.quarantined.length, 0, `${crashState}: ${JSON.stringify(recovery.quarantined)}`);
    assert.equal(db.prepare('SELECT state FROM supersede_disposition_operations WHERE disposition_operation_id=?').get(operation.disposition_operation_id).state, 'committed');
    assert.ok(db.prepare('SELECT id FROM prompts WHERE parent_queue_row_id=?').get(parentId));
  }
});

test('an applying action is safely re-run and receives one durable applied receipt', async () => {
  const parentId = failedRow('idempotent action replay');
  const calls = new Map();
  let crashed = false;
  const executor = async action => {
    calls.set(action.action_key, (calls.get(action.action_key) || 0) + 1);
    return { ok: true, endState: action.action_key };
  };
  await assert.rejects(queue.supersedeWithDisposition(parentId, {
    projectRoot: repositoryRoot,
    verifyOwner: deadOwner,
    physicalActionExecutor: executor,
    crashInjector(state) {
      if (!crashed && state === 'physical_action_completed_before_record') {
        crashed = true;
        throw new Error('crash-before-action-receipt');
      }
    },
  }), /crash-before-action-receipt/);
  const operation = db.prepare('SELECT * FROM supersede_disposition_operations WHERE parent_queue_row_id=?').get(parentId);
  const applying = db.prepare("SELECT * FROM supersede_disposition_actions WHERE disposition_operation_id=? AND state='applying'").get(operation.disposition_operation_id);
  assert.ok(applying);
  const recovery = await queue.recoverIncompleteSupersedeDispositions({
    projectRoots: { fixture: repositoryRoot },
    verifyOwner: deadOwner,
    physicalActionExecutor: executor,
  });
  assert.equal(recovery.quarantined.length, 0, JSON.stringify(recovery.quarantined));
  assert.equal(calls.get(applying.action_key), 2);
  const receipt = db.prepare('SELECT * FROM supersede_disposition_actions WHERE disposition_operation_id=? AND action_key=?').get(operation.disposition_operation_id, applying.action_key);
  assert.equal(receipt.state, 'applied');
  assert.equal(JSON.parse(receipt.completion_evidence_json).endState, applying.action_key);
  assert.throws(
    () => db.prepare('UPDATE supersede_disposition_operations SET resource_inventory_json=? WHERE disposition_operation_id=?')
      .run('[]', operation.disposition_operation_id),
    /supersede disposition plan is immutable/,
  );
});

test('a physical ambiguity is durably quarantined and startup recovery never drops it', async () => {
  const parentId = failedRow('physical quarantine');
  const result = await queue.supersedeWithDisposition(parentId, {
    projectRoot: repositoryRoot,
    verifyOwner: deadOwner,
    physicalActionExecutor: async action => ({
      ok: false,
      code: 'INJECTED_PHYSICAL_AMBIGUITY',
      message: { reason: 'nested ownership proof was inconclusive' },
      action: action.action_key,
    }),
  });
  assert.equal(result.code, 'SUPERSEDE_RECOVERY_REQUIRED');
  const operation = db.prepare('SELECT * FROM supersede_disposition_operations WHERE parent_queue_row_id=?').get(parentId);
  assert.equal(operation.state, 'recovery_required');
  assert.match(operation.error_json, /INJECTED_PHYSICAL_AMBIGUITY/);
  const recordedError = JSON.parse(operation.error_json);
  assert.equal(typeof recordedError.message, 'string');
  assert.match(recordedError.message, /nested ownership proof was inconclusive/);
  assert.doesNotMatch(recordedError.message, /\[object Object\]/);
  const recovery = await queue.recoverIncompleteSupersedeDispositions({
    projectRoots: { fixture: repositoryRoot },
    verifyOwner: deadOwner,
    physicalActionExecutor: noPhysicalMutation,
  });
  assert.equal(recovery.resumed.length, 0);
  assert.equal(db.prepare('SELECT state FROM supersede_disposition_operations WHERE disposition_operation_id=?').get(operation.disposition_operation_id).state, 'recovery_required');
  assert.equal(db.prepare('SELECT 1 FROM prompts WHERE parent_queue_row_id=?').get(parentId), undefined);
});

test('dependency-pool and Antigravity owners retire atomically and the parent cannot reclaim', async () => {
  const parentId = failedRow('release capacity');
  const secondId = failedRow('other pool owner');
  const thirdId = failedRow('third pool owner');
  const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot, encoding: 'utf8' }).trim();
  const timestamp = new Date().toISOString();
  const insertPool = db.prepare(`
    INSERT INTO worktree_dependency_pool (
      slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
      created_at, updated_at
    ) VALUES ('fixture', ?, ?, 'owned', ?, ?, ?, ?)
  `);
  insertPool.run(1, join(fixtureRoot, 'pool-1'), parentId, 'pool-token-1', timestamp, timestamp);
  insertPool.run(2, join(fixtureRoot, 'pool-2'), secondId, 'pool-token-2', timestamp, timestamp);
  insertPool.run(3, join(fixtureRoot, 'pool-3'), thirdId, 'pool-token-3', timestamp, timestamp);
  db.prepare(`
    INSERT INTO runner_launch_claims (
      queue_row_id, session_id, slug, runner, parallel_slot, sandbox_id,
      canonical_head_at_claim, execution_branch, worktree_path, run_token, state,
      created_at, updated_at
    ) VALUES (?, ?, 'fixture', 'antigravity', 1, 'sandbox', ?, ?, ?, ?, 'provisioning', ?, ?)
  `).run(parentId, `fixture--q${parentId}`, baseline, `run/q${parentId}`, join(fixtureRoot, 'ag-worktree'), `ag-${parentId}`, timestamp, timestamp);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_dependency_pool WHERE state='available'").get().count, 0);
  const result = await queue.supersedeWithDisposition(parentId, {
    projectRoot: repositoryRoot,
    verifyOwner: deadOwner,
    physicalActionExecutor: noPhysicalMutation,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug=? AND slot_id=1').get('fixture');
  assert.equal(slot.state, 'available');
  assert.equal(slot.owner_queue_row_id, null);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_dependency_pool WHERE state='available'").get().count, 1);
  const claim = db.prepare('SELECT * FROM runner_launch_claims WHERE queue_row_id=?').get(parentId);
  assert.equal(claim.state, 'failed');
  const repeat = await queue.supersedeWithDisposition(parentId, {
    projectRoot: repositoryRoot,
    verifyOwner: deadOwner,
    physicalActionExecutor: noPhysicalMutation,
  });
  assert.equal(repeat.newId, result.newId);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompts WHERE parent_queue_row_id=?').get(parentId).count, 1);
});

test('applying integration and live process ownership fail closed without a manifest or child', async () => {
  const integrationParent = failedRow('applying integration refusal');
  const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot, encoding: 'utf8' }).trim();
  const timestamp = new Date().toISOString();
  db.prepare(`
    INSERT INTO run_integration_transactions (
      queue_row_id, project, canonical_ref, run_branch, run_commit_hash,
      observed_canonical_tip, state, created_at, updated_at
    ) VALUES (?, 'fixture', 'refs/heads/master', ?, ?, ?, 'applying', ?, ?)
  `).run(integrationParent, `run/q${integrationParent}`, baseline, baseline, timestamp, timestamp);
  const integration = await queue.supersedeWithDisposition(integrationParent, {
    projectRoot: repositoryRoot,
    verifyOwner: deadOwner,
    physicalActionExecutor: noPhysicalMutation,
  });
  assert.equal(integration.code, 'SUPERSEDE_REFUSED_APPLYING_INTEGRATION');
  assert.equal(db.prepare('SELECT 1 FROM supersede_disposition_operations WHERE parent_queue_row_id=?').get(integrationParent), undefined);

  const liveParent = failedRow('live owner refusal');
  const live = await queue.supersedeWithDisposition(liveParent, {
    projectRoot: repositoryRoot,
    activeCodeProcesses: new Map([[`fixture--q${liveParent}`, { queueRowId: liveParent }]]),
    verifyOwner: deadOwner,
    physicalActionExecutor: noPhysicalMutation,
  });
  assert.equal(live.code, 'SUPERSEDE_REFUSED_LIVE_OWNER');
  assert.equal(db.prepare('SELECT 1 FROM supersede_disposition_operations WHERE parent_queue_row_id=?').get(liveParent), undefined);

  const bootFencedParent = failedRow('live launch owner boot refusal');
  launchAttempts.insertClaimedLaunchAttempt(db, {
    queueRowId: bootFencedParent,
    launchAttemptId: `live-${bootFencedParent}`,
    ownerPid: process.pid,
    ownerBootId: launchAttempts.currentLaunchAttemptBootId(),
  });
  const bootFenced = await queue.supersedeWithDisposition(bootFencedParent, {
    projectRoot: repositoryRoot,
    verifyOwner: deadOwner,
    physicalActionExecutor: noPhysicalMutation,
  });
  assert.equal(bootFenced.code, 'SUPERSEDE_REFUSED_LIVE_OWNER');
  assert.equal(bootFenced.evidence.processes[0].ownerBootId, launchAttempts.currentLaunchAttemptBootId());
});

test('dirty worktree is preserved under parent lineage before physical removal and DB retirement', async () => {
  const parentId = failedRow('dirty worktree preservation');
  const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot, encoding: 'utf8' }).trim();
  const worktreePath = join(fixtureRoot, `run-q${parentId}`);
  const branch = `run/q${parentId}`;
  execFileSync('git', ['branch', branch, baseline], { cwd: repositoryRoot, stdio: 'pipe' });
  execFileSync('git', ['worktree', 'add', worktreePath, branch], { cwd: repositoryRoot, stdio: 'pipe' });
  writeFileSync(join(worktreePath, 'seed.txt'), 'dirty work that must survive\n');
  const ownership = {
    queueRowId: parentId,
    worktreePath,
    baselineCommit: baseline,
    runBranch: branch,
    runToken: `dirty-${parentId}`,
    promptNumber: '6043',
  };
  const timestamp = new Date().toISOString();
  db.prepare(`
    INSERT INTO worktree_run_lifecycle (
      queue_row_id, slug, state, ownership_json, created_at, updated_at
    ) VALUES (?, 'fixture', 'provisioned', ?, ?, ?)
  `).run(parentId, JSON.stringify(ownership), timestamp, timestamp);
  db.prepare('UPDATE prompts SET metadata=? WHERE id=?').run(JSON.stringify({
    complexity: 'high',
    display: { label: 'visible', ownerPid: 999, nested: { sessionId: 'forbidden' } },
    worktreeRunOwnership: ownership,
    resolvedModel: 'stale-model',
  }), parentId);
  const result = await queue.supersedeWithDisposition(parentId, {
    projectRoot: repositoryRoot,
    verifyOwner: deadOwner,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(existsSync(worktreePath), false);
  const refs = execFileSync('git', ['for-each-ref', '--format=%(refname)', `refs/orbit/recovery/q${parentId}/`], { cwd: repositoryRoot, encoding: 'utf8' }).trim();
  assert.match(refs, new RegExp(`refs/orbit/recovery/q${parentId}/`));
  assert.equal(db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id=?').get(parentId).state, 'cleaned');
  const child = queue.getById(result.newId);
  const childMetadata = typeof child.metadata === 'string' ? JSON.parse(child.metadata) : child.metadata;
  assert.equal(childMetadata.originalPrompt.queueRowId, parentId);
  assert.equal(childMetadata.originalPrompt.content.includes('dirty worktree preservation'), true);
  assert.equal(childMetadata.executionConfiguration.complexity, 'high');
  assert.equal(JSON.stringify(childMetadata).match(/worktreeRunOwnership|ownerPid|sessionId|runToken|launchAttemptId/i), null);
  assert.notEqual(childMetadata.resolvedModel, 'stale-model');
});

test('evidence stays byte-identical and cache invalidation is post-commit for parent and child', async () => {
  const parentId = failedRow('evidence and cache ordering');
  queue.setVerdict(parentId, 'failed', {
    source: 'manual',
    evidence: { actor: 'test', immutable: true },
    terminalReason: { state: 'FAILED', headline: 'Fixture failed' },
  });
  const evidenceBefore = db.prepare('SELECT * FROM prompt_verdict_history WHERE queue_row_id=? ORDER BY id').all(parentId);
  db.prepare(`
    INSERT INTO git_truth_checks (
      queue_row_id, last_git_truth_check_at, last_checked_candidate_hash_set, result
    ) VALUES (?, ?, '[]', 'fixture')
  `).run(parentId, new Date().toISOString());
  db.prepare(`
    INSERT INTO semantic_diff_results (prompt_number, queue_row_id, outcome, finding_count)
    VALUES ('6043', ?, 'pass', 0)
  `).run(parentId);
  db.prepare(`
    INSERT INTO completion_projection_row_cache (
      project, row_id, algorithm_version, input_hash, output_hash, output_json, derived_at, generation
    ) VALUES ('fixture', ?, 1, 'input', 'output', '{}', ?, 1)
  `).run(parentId, new Date().toISOString());
  let physicalObservedPreCommitCaches = false;
  let afterCommitObserved = false;
  const result = await queue.supersedeWithDisposition(parentId, {
    projectRoot: repositoryRoot,
    verifyOwner: deadOwner,
    physicalActionExecutor: async () => {
      physicalObservedPreCommitCaches = Boolean(db.prepare('SELECT 1 FROM git_truth_checks WHERE queue_row_id=?').get(parentId));
      assert.equal(db.prepare('SELECT 1 FROM prompts WHERE parent_queue_row_id=?').get(parentId), undefined);
      return { ok: true };
    },
    afterCommit({ childId }) {
      afterCommitObserved = true;
      assert.equal(db.prepare('SELECT state FROM supersede_disposition_operations WHERE parent_queue_row_id=?').get(parentId).state, 'committed');
      assert.equal(db.prepare('SELECT 1 FROM git_truth_checks WHERE queue_row_id IN (?,?)').get(parentId, childId), undefined);
      assert.equal(db.prepare('SELECT 1 FROM semantic_diff_results WHERE queue_row_id IN (?,?)').get(parentId, childId), undefined);
      assert.equal(db.prepare('SELECT 1 FROM completion_projection_row_cache WHERE row_id IN (?,?)').get(parentId, childId), undefined);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(physicalObservedPreCommitCaches, true);
  assert.equal(afterCommitObserved, true);
  const oldEvidenceAfter = db.prepare(`
    SELECT * FROM prompt_verdict_history WHERE queue_row_id=? AND id IN (${evidenceBefore.map(() => '?').join(',')}) ORDER BY id
  `).all(parentId, ...evidenceBefore.map(row => row.id));
  assert.deepEqual(oldEvidenceAfter, evidenceBefore);
});
