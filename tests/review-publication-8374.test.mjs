import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { resolve, join, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { publicationIntentFromPrompt, resolvePublicationContract, projectConfigForPublicationContract,
  reviewPublicationRecoveryIntent, reviewPublicationRetargetRequired } from '../src/publication-contract.js';
import pipelinePolicy from '../src/modules/pipeline-action-policy.cjs';
import { prepareRunClaimContextAsync, prepareRunClaimContext, makeIsolationClaimHook,
  provisionRunWorktreeAsync, getRunLifecycle, clearRunOwnerProcess, defaultRunGitAsync } from '../src/worktree-run-isolation.js';
import { integrateIsolatedRun, projectCompletionEntry, ensureIntegrationTransactionSchema, recordIntegrationPush } from '../src/worktree-run-integration.js';
import { publishAndInspectCommit } from '../src/git-publish-state.js';
import { verifyMigrationDeployment, runMigrationReleaseGate } from '../src/migration-release-gate.js';
import { integratedRecoverySettlement } from '../src/operator-action-coverage.js';
import { resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';
import { settleCompletionDecision, completionDecisionProjection } from '../src/completion-decision.js';

const branch = 'codex/repair-r03';
const content = `[People] Prompt #8374 — review source\ncomplexity: high\naudit: false\npublication: review-only\npublication_branch: ${branch}\n\nKeep the deployment branch unchanged.`;
const config = { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' }, settings: { worktree: { dependencyMode: 'none', isolation: 'required' } } };

test('#8374 review-only instructions never fall back to the deployment publication target', () => {
  const legacy = 'Use review-only branches and draft PRs with hooks enabled. Do not merge/push to deployment branches.';
  assert.equal(publicationIntentFromPrompt(legacy).reviewOnly, true);
  const missing = resolvePublicationContract({ row: { content: legacy }, projectConfig: config });
  assert.equal(missing.mode, 'disabled');
  assert.equal(missing.branch, null);
  assert.match(missing.actionable, /explicit non-deployment/);
  assert.throws(() => projectConfigForPublicationContract(config, missing), /explicit non-deployment/);
  const contract = resolvePublicationContract({ row: { content }, projectConfig: config });
  assert.equal(contract.branch, branch);
  assert.equal(contract.reviewOnly, true);
  assert.equal(contract.actionable, null);
  assert.equal(projectConfigForPublicationContract(config, contract).gitPublish.branch, branch);
  const effective = projectConfigForPublicationContract(config, contract);
  assert.equal(resolvePublicationContract({ row: { content }, projectConfig: effective }).actionable, null);
  for (const target of ['master', 'codex/../master', 'codex/x.lock', 'codex/x//y', 'codex/x;touch-pwn', 'codex/.hidden']) {
    assert.ok(resolvePublicationContract({ row: { content: content.replace(branch, target) }, projectConfig: config }).actionable);
  }
});

test('#8374 legacy recovery changes only publication intent with an exact terminal run identity', () => {
  const row = { status: 'failed', run_commit_hash: 'a'.repeat(40), content: 'Use review-only branches and draft PRs with hooks enabled.' };
  const intent = reviewPublicationRecoveryIntent({ row, projectConfig: config, branch, expectedCommit: row.run_commit_hash });
  assert.equal(intent.branch, branch);
  assert.equal(intent.reviewOnly, true);
  for (const change of [{ row: { ...row, status: 'running' } }, { expectedCommit: 'b'.repeat(40) },
    { branch: 'master' }, { row: { ...row, content: 'Ship to master' } }]) {
    assert.throws(() => reviewPublicationRecoveryIntent({ row, projectConfig: config, branch, expectedCommit: row.run_commit_hash, ...change }));
  }
  assert.equal(row.status, 'failed');
});

test('#8374 operator recovery admits only an exact verified legacy receipt to a different review target', () => {
  const row = { id: 1528, project: 'people', status: 'failed', content,
    run_commit_hash: 'a'.repeat(40), commit_verified_hash: 'a'.repeat(40), integrated_commit_hash: 'b'.repeat(40) };
  const contract = resolvePublicationContract({ row, projectConfig: config });
  const transaction = { queue_row_id: row.id, project: row.project, run_commit_hash: row.run_commit_hash,
    integrated_commit_hash: row.integrated_commit_hash, canonical_ref: 'refs/heads/master' };
  const item = { ...row, integrationProjectAvailable: true, hasIntegrationOwnership: true };
  assert.equal(pipelinePolicy.evaluateIntegrationEligibility(item).allowed, false);
  assert.equal(reviewPublicationRetargetRequired({ row, contract, transaction }), true);
  assert.equal(pipelinePolicy.evaluateIntegrationEligibility({ ...item,
    reviewPublicationRetargetRequired: reviewPublicationRetargetRequired({ row, contract, transaction }) }).allowed, true);
  for (const change of [{ transaction: null }, { transaction: { ...transaction, run_commit_hash: 'c'.repeat(40) } },
    { transaction: { ...transaction, integrated_commit_hash: 'c'.repeat(40) } },
    { transaction: { ...transaction, queue_row_id: 9 } }, { transaction: { ...transaction, project: 'other' } },
    { transaction: { ...transaction, canonical_ref: `refs/heads/${branch}` } },
    { row: { ...row, commit_verified_hash: 'c'.repeat(40) } }, { row: { ...row, status: 'running' } },
    { row: { ...row, status: 'completed' } }, { contract: { ...contract, reviewOnly: false } }]) {
    assert.equal(reviewPublicationRetargetRequired({ row, contract, transaction, ...change }), false);
  }
});

test('#8374 review publication defers production commands and retains Partial implementation', async () => {
  const publicationContract = resolvePublicationContract({ row: { content }, projectConfig: config });
  const runCommand = () => assert.fail('Review publication must not execute a production command');
  assert.equal((await runMigrationReleaseGate({ publicationContract, runCommand })).productionReleaseDeferred, true);
  assert.equal((await verifyMigrationDeployment({ publicationContract, runCommand })).productionReleaseDeferred, true);
  assert.equal(integratedRecoverySettlement({ report_status: 'Partial', status: 'failed', implementation_completeness: 'incomplete' },
    { state: 'integrated' }, 'a'.repeat(40)).verdict, 'partial');
  assert.equal(integratedRecoverySettlement({ report_status: 'Shipped', status: 'failed', implementation_completeness: 'complete' },
    { state: 'integrated' }, 'a'.repeat(40)).verdict, 'shipped');
});

function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

for (const [legacy, publishedTarget, publishedWork] of [[false, true], [true, true], [false, false], [true, true, true]]) test(`#8374 real Git ${publishedWork ? 'published legacy recovery' : legacy ? 'legacy recovery' : publishedTarget ? 'queued claim' : 'first review publication'} integrates, publishes and projects only its review branch`, async t => {
  // #8529: a managed checkout + pre-push checkout + fixture repo exceeded
  // Windows MAX_PATH at canonical-write mkdtemp (observed path > 260 chars).
  // Keep each unique fixture under this repository's canonical .orbit/tmp,
  // avoiding the extra checkout nesting. No production Git/config is mutated.
  const common = git(process.cwd(), ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const scratch = join(basename(common) === '.git' ? dirname(common) : resolve('.'), '.orbit', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'review-8374-')), repo = join(root, 'repo'), remote = join(root, 'remote.git');
  mkdirSync(repo); git(repo, ['init', '-b', 'master']); git(repo, ['config', 'user.name', 'Orbit Test']); git(repo, ['config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(repo, '.gitignore'), '.orbit/\n.worktrees/\n'); writeFileSync(join(repo, 'app.txt'), 'base\n');
  git(repo, ['add', '.']); git(repo, ['commit', '-m', 'base']);
  git(repo, ['init', '--bare', remote]); git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['branch', branch]); git(repo, ['push', '-u', 'origin', 'master', ...(publishedTarget ? [branch] : [])]);
  if (!publishedTarget) git(repo, ['branch', '--set-upstream-to', 'origin/master', branch]); // Deliberately stale tracking must not redirect logs.
  const master = git(repo, ['rev-parse', 'master']);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, content TEXT, metadata TEXT,
    launch_state TEXT, commit_verified_hash TEXT, commit_verified_at TEXT, reported_commit_hash TEXT,
    terminal_reason TEXT, sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER, prompt_number TEXT,
    report_status TEXT, report_summary TEXT, implementation_completeness TEXT, push_confirmed_at TEXT)`);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.prepare("INSERT INTO prompts (id,project,status,content,metadata,prompt_number,report_status,implementation_completeness) VALUES (1,'people','running',?,'{}','8374','Shipped','complete')").run(legacy ? 'Implement source' : content);
  const project = { ...config, path: repo };
  const candidateRow = db.prepare('SELECT * FROM prompts WHERE id=1').get();
  const claim = await prepareRunClaimContextAsync({ projectRoot: repo, projectEntry: project, candidateRow });
  assert.equal(claim.canonicalRef, legacy ? 'refs/heads/master' : `refs/heads/${branch}`);
  if (!legacy) assert.equal(prepareRunClaimContext({ projectRoot: repo, projectEntry: project, candidateRow }).canonicalRef, claim.canonicalRef);
  makeIsolationClaimHook({ slug: 'people', projectRoot: repo, ...claim })(db, 1);
  const ownership = getRunLifecycle(db, 1).ownership;
  await provisionRunWorktreeAsync({ db, projectRoot: repo, ownership });
  writeFileSync(join(ownership.worktreePath, 'app.txt'), 'repaired\n');
  git(ownership.worktreePath, ['add', 'app.txt']); git(ownership.worktreePath, ['commit', '-m', '[People] Prompt #8374 — repair']);
  const commit = git(ownership.worktreePath, ['rev-parse', 'HEAD']);
  db.prepare('UPDATE prompts SET commit_verified_hash=?, commit_verified_at=CURRENT_TIMESTAMP, content=? WHERE id=1').run(commit, content);
  if (legacy) {
    ensureIntegrationTransactionSchema(db);
    db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id,project,canonical_ref,run_branch,run_commit_hash,observed_canonical_tip,integrated_commit_hash,state,created_at,updated_at)
      VALUES (1,'people','refs/heads/master',?,?,?,?,'row_recorded','fixture','fixture')`)
      .run(ownership.runBranch, commit, master, master);
    if (publishedWork) {
      const acceptance = git(repo, ['commit-tree', `${commit}^{tree}`, '-p', commit, '-m', 'Additive source acceptance']);
      git(repo, ['update-ref', `refs/heads/${branch}`, acceptance, master]);
      git(repo, ['push', 'origin', branch]);
    }
    db.prepare("UPDATE prompts SET status='failed', run_commit_hash=?, integrated_commit_hash=? WHERE id=1").run(commit, master);
    const row = db.prepare('SELECT * FROM prompts WHERE id=1').get();
    const retarget = reviewPublicationRetargetRequired({ row,
      contract: resolvePublicationContract({ row, projectConfig: project }),
      transaction: db.prepare('SELECT * FROM run_integration_transactions WHERE queue_row_id=1').get() });
    assert.equal(retarget, true);
    assert.equal(pipelinePolicy.evaluateIntegrationEligibility({ ...row,
      integrationProjectAvailable: true, hasIntegrationOwnership: true, reviewPublicationRetargetRequired: retarget }).allowed, true);
  }
  clearRunOwnerProcess(db, 1);
  const integrated = await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 1, attributedCommit: commit,
    projectConfig: project, worktreeConfig: claim.worktreeConfig, cleanupBranch: false,
    runMigrationCommand: () => assert.fail('No production release') });
  assert.equal(integrated.state, publishedWork ? 'already-done' : 'integrated', JSON.stringify(integrated));
  const integratedCommit = db.prepare('SELECT integrated_commit_hash FROM prompts WHERE id=1').get().integrated_commit_hash;
  writeFileSync(join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n[ "$(cat app.txt)" = "repaired" ] || exit 1\n', { mode: 0o755 });
  assert.equal(db.prepare('SELECT canonical_ref FROM run_integration_transactions WHERE queue_row_id=1').get().canonical_ref, `refs/heads/${branch}`);
  const publicationContract = resolvePublicationContract({ row: db.prepare('SELECT * FROM prompts WHERE id=1').get(), projectConfig: project });
  const row = db.prepare('SELECT * FROM prompts WHERE id=1').get();
  const decision = settleCompletionDecision({ db, row, projectConfig: projectConfigForPublicationContract(project, publicationContract), scheduleRetries: false,
    facts: [{ evidenceKey: 'implementation', status: 'present', sourceCommit: commit, observationVersion: 1 }] });
  assert.equal(decision.destination.branch, branch);
  assert.equal(decision.destination.remoteRef, `refs/remotes/origin/${branch}`);
  assert.equal(completionDecisionProjection(db, row, project).destination.branch, branch);
  const published = await publishAndInspectCommit({ cwd: repo, commit: integratedCommit,
    project: projectConfigForPublicationContract(project, publicationContract) });
  assert.equal(published.state, 'SHIPPED', JSON.stringify(published));
  const pushReceipt = recordIntegrationPush({ db, projectRoot: repo, queueRowId: 1, pushed: true, pushRequired: true, result: published });
  assert.equal(pushReceipt.ok, true, JSON.stringify(pushReceipt));
  assert.ok(db.prepare('SELECT push_confirmed_at FROM prompts WHERE id=1').get().push_confirmed_at);
  git(repo, ['merge-base', '--is-ancestor', commit, `origin/${branch}`]);
  assert.equal(git(repo, ['rev-parse', 'master']), master);
  assert.equal(git(remote, ['rev-parse', 'master']), master);
  assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'base\n');
  const projection = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 1, promptNumber: '8374',
    worktreeConfig: claim.worktreeConfig, runGitAsync: defaultRunGitAsync });
  assert.equal(projection.state, 'projected', JSON.stringify(projection));
  assert.equal(git(repo, ['rev-parse', 'master']), master);
  assert.equal(git(remote, ['rev-parse', 'master']), master);
  assert.match(git(remote, ['show', `${branch}:COMPLETION_LOG.md`]), /8374/);
  const ready = resolveDependencySatisfaction({ dependency: '8374', queueRows: [{ id: 1, project: 'people',
    status: 'failed', report_status: 'Shipped', integrated_commit_hash: integratedCommit,
    push_confirmed_at: new Date().toISOString(), terminal_reason: JSON.stringify({ state: 'INTEGRATED_NOT_PUBLISHED',
      evidence: { integrationCommit: integratedCommit } }) }] });
  assert.equal(ready.satisfied, true);
});
