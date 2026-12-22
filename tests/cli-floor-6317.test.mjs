import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const TEST_ROOT = resolve('.orbit-tmp');
mkdirSync(TEST_ROOT, { recursive: true });
const stateRoot = mkdtempSync(join(TEST_ROOT, 'cli-floor-state-'));
writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({ projectsRoot: join(stateRoot, 'projects'), projects: {}, settings: {} }));
const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
const previousDisableGitHooks = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_CONFIG_DIR = stateRoot;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';

// ESM static imports are evaluated before this module body. Keep every project
// import below the redirect so any future queue dependency observes stateRoot,
// rather than silently retaining the operator's production config directory.
const {
  clearRunOwnerProcess,
  ensureRunLifecycleSchema,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionRunWorktree,
  transitionRunLifecycle,
} = await import('../src/worktree-run-isolation.js');
const { RUN_LIFECYCLE_STATES } = await import('../src/worktree-isolation-contracts.js');
const { integrateIsolatedRun } = await import('../src/worktree-run-integration.js');
const { plainWorktreeFallbackContext, resolveIsolationClaimContext } = await import('../src/spawn/spawn-claude-code.js');
const queue = await import(`../src/queue.js?cli-floor-6317=${randomUUID()}`);
await queue.initQueue();

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ORBIT_TEST_DISABLE_GIT_HOOKS: '1' };
  delete env.GIT_INDEX_FILE;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function repoFixture(label) {
  const root = mkdtempSync(join(TEST_ROOT, `${label}-`));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'fixture.txt'), 'base\n');
  git(repo, ['add', '--', 'fixture.txt']);
  git(repo, ['commit', '-m', 'base']);
  return { root, repo, baseline: git(repo, ['rev-parse', 'HEAD']).toLowerCase() };
}

test.after(() => {
  try { queue.getDb().close(); } catch {}
  if (previousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
  if (previousDisableGitHooks == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = previousDisableGitHooks;
  rmSync(stateRoot, { recursive: true, force: true });
});

test('pool claim refusal falls through to a plain per-run worktree and integrates normally', async () => {
  const f = repoFixture('claim-fallback');
  try {
    const project = `cli-floor-${randomUUID()}`;
    const id = queue.enqueue(project, '[Orbit] Prompt #6317 — fallback fixture\ncomplexity: high', null, 'pending');
    const db = queue.getDb();
    ensureRunLifecycleSchema(db);
    const poolHook = makeIsolationClaimHook({
      slug: project,
      projectRoot: f.repo,
      canonicalRef: 'refs/heads/master',
      baselineCommit: f.baseline,
      dependencyMode: 'pool',
    });
    const plainHook = makeIsolationClaimHook({
      slug: project,
      projectRoot: f.repo,
      canonicalRef: 'refs/heads/master',
      baselineCommit: f.baseline,
      dependencyMode: 'none',
    });
    let fallbackReason = null;
    const row = queue.dequeueById(id, {
      source: 'cli-floor-fixture',
      isolationClaimHook: poolHook,
      isolationClaimFallbackHook: plainHook,
      onIsolationClaimFallback: (_selected, rejected) => {
        fallbackReason = rejected.detail;
        queue.mergeMetadata(id, { fallback_reason: rejected.detail, fallback_stage: 'pool-claim-hook' });
      },
    });

    assert.ok(row, 'the same row must be claimed through the fallback hook');
    assert.match(fallbackReason, /capacity exhausted/);
    const ownership = getRunLifecycle(db, id).ownership;
    assert.equal(ownership.slotId ?? null, null);
    assert.notEqual(resolve(ownership.worktreePath), resolve(f.repo), 'fallback must never use the shared canonical checkout');
    assert.match(ownership.worktreePath.replace(/\\/g, '/'), new RegExp(`/\.worktrees/run-q${id}$`));
    const persistedMetadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(id).metadata);
    assert.equal(persistedMetadata.fallback_reason, fallbackReason);

    provisionRunWorktree({ db, projectRoot: f.repo, ownership });
    transitionRunLifecycle(db, id, RUN_LIFECYCLE_STATES.RUNNING);
    writeFileSync(join(ownership.worktreePath, 'fixture.txt'), 'fallback integrated\n');
    git(ownership.worktreePath, ['add', '--', 'fixture.txt']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #6317 — fallback fixture']);
    const runCommit = git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase();
    db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?').run(runCommit, id);
    clearRunOwnerProcess(db, id);

    const outcome = await integrateIsolatedRun({ db, projectRoot: f.repo, queueRowId: id, promptNumber: 6317 });
    assert.equal(outcome.state, 'integrated');
    assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8').replace(/\r\n/g, '\n'), 'fallback integrated\n');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a retry ignores dirty slot 1 and claims compatible slot 2', () => {
  const f = repoFixture('retry-any-slot');
  try {
    const db = queue.getDb();
    const project = `retry-slot-${randomUUID()}`;
    const id = queue.enqueue(project, '[Orbit] Prompt #6317 — retry slot fixture\ncomplexity: high', null, 'pending');
    db.prepare('UPDATE prompts SET retries = 2 WHERE id = ?').run(id);
    ensureRunLifecycleSchema(db);
    const insert = db.prepare(`INSERT INTO worktree_dependency_pool
      (slug, slot_id, worktree_path, state, dependency_fingerprint, last_error, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'fixture-fingerprint', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`);
    insert.run(project, 1, join(f.repo, '.worktrees', 'dependency-pool', 'slot-1'), 'unavailable', 'dependency-dirty');
    insert.run(project, 2, join(f.repo, '.worktrees', 'dependency-pool', 'slot-2'), 'available', null);
    const hook = makeIsolationClaimHook({
      slug: project,
      projectRoot: f.repo,
      canonicalRef: 'refs/heads/master',
      baselineCommit: f.baseline,
      dependencyMode: 'pool',
    });

    const row = queue.dequeueById(id, { source: 'retry-any-slot-fixture', isolationClaimHook: hook });
    assert.ok(row);
    assert.equal(getRunLifecycle(db, id).ownership.slotId, 2);
    const dirtySlot = db.prepare('SELECT state, last_error FROM worktree_dependency_pool WHERE slug = ? AND slot_id = 1').get(project);
    assert.equal(dirtySlot.state, 'unavailable');
    assert.equal(dirtySlot.last_error, 'dependency-dirty');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('plain fallback context preserves the pinned baseline while removing only pool dependency placement', () => {
  const source = {
    enabled: true,
    canonicalRef: 'refs/heads/master',
    baselineCommit: 'a'.repeat(40),
    worktreeConfig: {
      isolation: 'required', dependencyMode: 'pool', nativeModules: [{ name: 'node-pty' }],
      provision: { command: 'npm', args: ['ci'] },
    },
  };
  const fallback = plainWorktreeFallbackContext(source, 'slot 1 dependency-dirty', 'pool-slot-assignment');
  assert.equal(fallback.canonicalRef, source.canonicalRef);
  assert.equal(fallback.baselineCommit, source.baselineCommit);
  assert.equal(fallback.worktreeConfig.dependencyMode, 'install');
  assert.equal(fallback.worktreeConfig.fallbackMode, 'isolated-install');
  assert.equal(fallback.fallbackReason, 'slot 1 dependency-dirty');
  assert.equal(source.worktreeConfig.dependencyMode, 'pool', 'the original context remains immutable to callers');
});

test('claim-context refusal and exception both produce a named row-stamp callback', async () => {
  const common = {
    captureStrandedWorkBeforeClaim: async () => {},
    db: {},
    isolationEnabled: true,
    log: () => {},
    preClaimRow: { id: 6317 },
    projectConfig: {},
    projectRoot: 'fixture-root',
    reconcileProjectScaffold: async () => {},
    runIndexJanitor: async () => ({ ran: false }),
    setPhase: () => {},
    slug: 'orbit',
  };
  const heldStamps = [];
  const held = await resolveIsolationClaimContext({
    ...common,
    completeHeldCommitsBeforeClaim: async () => ({ safeToClaim: false, reason: 'held commit needs recovery' }),
    detectStrandedWorkBeforeClaim: async () => {},
    prepareRunClaimContext: async () => { throw new Error('must not run'); },
    recordFailure: (stage, reason) => heldStamps.push({ stage, reason }),
  });
  assert.equal(held.shouldContinue, true);
  assert.equal(held.rowDeferral.queueRowId, 6317);
  assert.deepEqual(heldStamps.map(item => item.stage), ['held-commits']);
  assert.match(heldStamps[0].reason, /held commit needs recovery/);

  const catchStamps = [];
  const failed = await resolveIsolationClaimContext({
    ...common,
    completeHeldCommitsBeforeClaim: async () => ({ safeToClaim: true }),
    detectStrandedWorkBeforeClaim: async () => {},
    prepareRunClaimContext: async () => { throw new Error('baseline fingerprint refused'); },
    recordFailure: (stage, reason) => catchStamps.push({ stage, reason }),
  });
  assert.equal(failed.shouldContinue, true);
  assert.equal(failed.claimContext, null);
  assert.equal(failed.rowDeferral.queueRowId, 6317);
  assert.deepEqual(catchStamps, [{ stage: 'claim-context', reason: 'baseline fingerprint refused' }]);
});

test('spawn wiring retains marker scan and credential/bootstrap setup after activating plain fallback', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(source, /scanQueueMergeMarkers[\s\S]*?_activatePlainWorktreeFallback[\s\S]*?ensureAgentTrust/);
  assert.match(source, /onIsolationClaimFallback:[\s\S]*?_activatePlainWorktreeFallback/);
  assert.match(source, /'pool-capacity',[\s\S]*?No compatible dependency-pool slot is available/);
  assert.match(source, /if \(_isolationClaimCtx\.fallbackReason\)[\s\S]*?CLI-floor fallback bypassed stale isolation capacity/);
  assert.match(source, /catch \(poolProvisionError\)[\s\S]*?_releasePostClaimExitOwnership[\s\S]*?_activatePlainWorktreeFallback\('pool-slot-assignment'[\s\S]*?dependencyMode: 'install'[\s\S]*?_provisionClaimedRunWorktree\(\)/);
  assert.doesNotMatch(source, /dependency pool provisioning failed — claim deferred for retry/);
  assert.doesNotMatch(source, /fallback[\s\S]{0,200}(?:executionRoot|cwd)\s*=\s*projectRoot/i);
});
