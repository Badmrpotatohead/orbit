import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';

mkdirSync(resolve('.orbit/tmp'), { recursive: true });
const root = mkdtempSync(resolve('.orbit/tmp/review-admission-8374-'));
process.env.ORBIT_CONFIG_DIR = root;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
const project = 'review-admission';
writeFileSync(join(root, 'config.json'), JSON.stringify({ settings: { nodeName: 'ReviewAdmissionTest' },
  projects: { [project]: { path: root, gitPublish: { mode: 'push-upstream', branch: 'master', remote: 'origin' } } } }));
const queue = await import('../src/queue.js');
const { buildRetrySuccessorMetadata } = await import('../src/retry-successor.js');
const { resolvePublicationContract, assertReviewPublicationContract } = await import('../src/publication-contract.js');
const { runAutoRelaunchRecoveryCycle } = await import('../src/auto-relaunch-recovery.js');
await queue.initQueue();
test.after(async () => {
  queue.getDb().close();
  const { resetConfigCacheForTests } = await import('../src/config.js');
  resetConfigCacheForTests();
  // Windows can briefly retain the directory handle after watcher shutdown.
  // Use the same bounded async cleanup as the Apollo Live flow fixtures.
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
const legacy = '[Orbit] Prompt #8388 — Repair the scoped Mac native verification and worktree execution lane\ncomplexity: high\naudit: false\n\nUse review-only branches and draft PRs with hooks enabled. Do not merge/push to deployment branches.';
const explicit = legacy.replace('audit: false', 'audit: false\npublication: review-only\npublication_branch: codex/people-v1-repair-20261024');

test('#8374 the exact #8388 missing-target prompt is refused before queue insertion', () => {
  const before = queue.getDb().prepare('SELECT count(*) AS n FROM prompts').get().n;
  assert.throws(() => queue.enqueue(project, legacy), error => error.code === 'INVALID_REVIEW_PUBLICATION_TARGET'
    && error.terminalReason.retryable === false);
  assert.equal(queue.getDb().prepare('SELECT count(*) AS n FROM prompts').get().n, before);
});

test('#8374 edits replace stale publication metadata atomically and reject invalid replacement without changing the row', () => {
  const id = queue.enqueue(project, '[Orbit] Prompt #8388 — Source repair\ncomplexity: high\naudit: false', { retained: 'keep' }, 'pending_approval');
  const original = queue.getById(id);
  const rejected = queue.editPendingPrompt({ id, project, content: legacy,
    expectedContentHash: queue.pendingPromptContentHash(original.content) });
  assert.equal(rejected.code, 'INVALID_REVIEW_PUBLICATION_TARGET');
  assert.equal(queue.getById(id).content, original.content);
  const edited = queue.editPendingPrompt({ id, project, content: explicit,
    expectedContentHash: queue.pendingPromptContentHash(original.content) });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  const row = queue.getById(id);
  const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
  assert.equal(metadata.retained, 'keep');
  assert.equal(metadata.publicationIntent.branch, 'codex/people-v1-repair-20261024');
  assert.equal(row.status, 'pending_approval');
  assert.equal(resolvePublicationContract({ row }).branch, metadata.publicationIntent.branch);
});

test('#8374 a retry retains review target authority while discarding stale runner ownership', () => {
  const branch = 'codex/people-v1-repair-20261024';
  const metadata = buildRetrySuccessorMetadata({ id: 1529, project, content: explicit,
    metadata: JSON.stringify({ publicationIntent: { requirement: 'remote-canonical', reviewOnly: true, branch, remote: 'origin' },
      worktreePath: '/old/slot', ownerPid: 123, launchAttempt: 'old' }) });
  assert.equal(metadata.publicationIntent.branch, branch);
  assert.equal(metadata.publicationIntent.remote, 'origin');
  assert.equal(metadata.worktreePath, undefined);
  assert.equal(metadata.ownerPid, undefined);
  assert.equal(metadata.launchAttempt, undefined);
});

test('#8374 a legacy invalid claim surfaces once through the existing nonretryable deferral', async () => {
  const id = queue.enqueue(project, explicit, null, 'pending');
  let invalid;
  try { assertReviewPublicationContract(resolvePublicationContract({ row: { content: legacy } })); }
  catch (error) { invalid = error; }
  assert.equal(invalid.code, 'INVALID_REVIEW_PUBLICATION_TARGET');
  const contract = resolvePublicationContract({ row: { content: legacy } });
  assert.equal(contract.reviewOnly, true);
  const terminalReason = invalid.terminalReason;
  const result = queue.recordLaunchDeferral(id, { gate: 'claim-context', reason: contract.actionable, terminalReason });
  assert.equal(result.ok, true, JSON.stringify(result));
  const row = queue.getById(id);
  assert.equal(row.status, 'launch_failed');
  assert.equal(row.launch_state, 'terminal');
  const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
  assert.equal(metadata.launchRetry.attempt, 1);
  assert.equal(metadata.launchRetry.retryable, false);
  const cycle = await runAutoRelaunchRecoveryCycle({ db: queue.getDb(),
    classify: () => assert.fail('An explicit nonretryable configuration must not be reconsidered'),
    retrySameRow: () => assert.fail('An explicit nonretryable configuration must not relaunch') });
  assert.equal(cycle.relaunched.length, 0);
  assert.ok(cycle.refused.some(item => item.queueRowId === id && item.code === 'AUTOMATIC_LAUNCH_RETRY_DISABLED'));
});
