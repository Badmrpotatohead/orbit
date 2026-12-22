// Worktree isolation Phase 1 — execution isolation (design v2).
// Covers: claim atomicity (ownership persisted WITH the claim, rollback on hook
// failure), provisioning against a real throwaway repo, cwd routing, both
// provisioning-failure modes (no silent fallback), cleanup lifecycle states,
// and spec acceptance tests 9 and 10.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  prepareRunClaimContext,
  makeIsolationClaimHook,
  provisionRunWorktree,
  provisionRunDependencies,
  classifyProvisioningFailure,
  resolveRunProvisioningDecision,
  discardStaleRunOwnership,
  buildCapacityPauseReason,
  countCapWorktrees,
  bindRunOwnerProcess,
  transitionRunLifecycle,
  getRunLifecycle,
  ensureRunLifecycleSchema,
  cleanupRunWorktree,
  retireUnregisteredRunOwnership,
  sweepRunWorktrees,
  chooseExecutionRoot,
  isRunWorktreePath,
  isDependencyPoolSlotPath,
  isManagedRunTreePath,
  DEPENDENCY_POOL_SIZE,
  DEPENDENCY_POOL_MAX_SLOTS,
  runWorktreePathForRow,
  resolveCanonicalRef,
  resolveCanonicalRefAsync,
  worktreeConfigForProject,
  RUN_OWNER_MARKER,
} from '../src/worktree-run-isolation.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { claimPromptForRunnerWithDb } from '../src/queue.js';
import { ensureDispatchApprovalSchema, stampTestFixtureApproval } from '../src/dispatch-approval-authority.js';

const PROJECT_ROOT = resolve('.');
const TEST_ROOT = join(PROJECT_ROOT, '.orbit-tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args, env = {}) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete childEnv.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete childEnv[`GIT_CONFIG_KEY_${i}`];
    delete childEnv[`GIT_CONFIG_VALUE_${i}`];
  }
  delete childEnv.GIT_CONFIG_COUNT;
  Object.assign(childEnv, env);
  const result = spawnSync('git', args, { cwd, env: childEnv, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function makePromptsSchema(db) {
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
      sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
      claimed_by TEXT, launch_attempt_id TEXT, expected_worktree TEXT,
      launch_state TEXT, launch_stage TEXT, launch_stage_started_at TEXT,
      launch_stage_deadline_at TEXT, launch_stage_reason TEXT,
      lease_started_at TEXT, source_queue_id INTEGER, started_at TEXT,
      owner_pid INTEGER, owner_session_id TEXT, state_entered_at TEXT,
      state_deadline_at TEXT, next_recheck_at TEXT, error TEXT, stderr TEXT,
      review_ack INTEGER, review_skipped INTEGER, review_status TEXT
    );
    CREATE TABLE subtasks (queue_entry_id INTEGER, worktree TEXT);
  `);
}

function fixture(prefix = 'wt-iso-') {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-m', 'base']);
  const db = new DatabaseSync(':memory:');
  makePromptsSchema(db);
  const close = () => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, db, close };
}

function projectEntry(extra = {}) {
  return { settings: { worktree: {
    isolation: 'required', dependencyMode: 'none', nativeRuntime: 'node', nativeModules: [], ...extra,
  } } };
}

function claimCtxFor(repo, entry = projectEntry()) {
  return prepareRunClaimContext({ projectRoot: repo, projectEntry: entry });
}

function claimFixturePrompt(db, id, options) {
  ensureDispatchApprovalSchema(db);
  const approval = stampTestFixtureApproval(db, id);
  assert.equal(approval.ok, true, approval.error || `failed to approve fixture row ${id}`);
  return claimPromptForRunnerWithDb(db, id, options);
}

// ── config + canonical ref ───────────────────────────────────────────────────

test('worktreeConfigForProject: always-on — absent config is required; garbage still THROWS', () => {
  assert.equal(worktreeConfigForProject(undefined).isolation, 'required');
  assert.equal(worktreeConfigForProject({ settings: {} }).isolation, 'required');
  // A configured legacy tri-state value is tolerated but no longer changes behavior.
  assert.equal(worktreeConfigForProject({ settings: { worktree: { isolation: 'disabled' } } }).isolation, 'required');
  assert.throws(() => worktreeConfigForProject({ settings: { worktree: { isolation: 'requird', nativeRuntime: 'node', nativeModules: [] } } }), /isolation/);
  assert.throws(() => worktreeConfigForProject({ settings: { worktree: {
    isolation: 'required', provision: 'npm ci', nativeRuntime: 'node', nativeModules: [],
  } } }), /free-form/);
});

test('resolveCanonicalRef: attached HEAD wins; configured branch overrides; detached with no master/main throws', () => {
  const { repo, close } = fixture();
  try {
    assert.equal(resolveCanonicalRef({ projectRoot: repo }), 'refs/heads/master');
    assert.equal(resolveCanonicalRef({ projectRoot: repo, configuredBranch: 'release' }), 'refs/heads/release');
    // Detached HEAD still finds refs/heads/master by probe.
    const head = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', '--detach', head]);
    assert.equal(resolveCanonicalRef({ projectRoot: repo }), 'refs/heads/master');
  } finally { close(); }
});

test('resolveCanonicalRef: separates expected-negative probes from infrastructure failures', async () => {
  const negatives = [
    { ok: false, status: 1, stderr: 'detached HEAD' },
    { ok: false, status: 1, stderr: 'missing master' },
    { ok: false, status: 1, stderr: 'missing main' },
  ];
  const runNegative = () => negatives.shift();
  assert.throws(() => resolveCanonicalRef({ projectRoot: 'detached-repo', runGit: runNegative }), (error) => {
    assert.equal(error.result?.kind, 'no_canonical_branch');
    assert.equal(error.kind, undefined);
    assert.equal(error.result.probes.length, 3);
    return true;
  });

  for (const [kind, error] of [
    ['worker_spawn', Object.assign(new Error('worker exited'), { code: 'EWORKER' })],
    ['timeout', Object.assign(new Error('slow'), { code: 'ETIMEDOUT', timeout: 321 })],
    ['permission', Object.assign(new Error('denied'), { code: 'EACCES' })],
    ['git_nonzero', null],
  ]) {
    assert.throws(() => resolveCanonicalRef({ projectRoot: 'broken-repo', runGit: () => ({ ok: false, status: 128, stderr: 'x'.repeat(70_000), error }) }), (caught) => {
      assert.equal(caught.kind, kind);
      assert.equal(caught.probe, 'symbolic-ref HEAD');
      assert.equal(caught.status, 128);
      assert.ok(caught.status !== null || caught.code);
      assert.equal(caught.timeout, kind === 'timeout' ? 321 : null);
      assert.ok(caught.stderr.length <= 64 * 1024);
      return true;
    });
  }

  const asyncNegatives = [
    { ok: false, status: 1, stderr: 'detached HEAD' },
    { ok: false, status: 1, stderr: 'missing master' },
    { ok: false, status: 1, stderr: 'missing main' },
  ];
  await assert.rejects(
    resolveCanonicalRefAsync({ projectRoot: 'detached-repo', runGit: async () => asyncNegatives.shift() }),
    error => error.result?.kind === 'no_canonical_branch',
  );
  await assert.rejects(
    resolveCanonicalRefAsync({ projectRoot: 'broken-repo', runGit: async () => ({ ok: false, status: 128, stderr: 'bad ref' }) }),
    error => error.kind === 'git_nonzero',
  );
});

test('prepareRunClaimContext: always enabled; pins baseline to canonical tip', () => {
  const { repo, close } = fixture();
  try {
    const zeroConfig = prepareRunClaimContext({ projectRoot: repo, projectEntry: { settings: {} } });
    assert.equal(zeroConfig.enabled, true);
    const ctx = claimCtxFor(repo);
    assert.equal(ctx.enabled, true);
    assert.equal(ctx.canonicalRef, 'refs/heads/master');
    assert.equal(ctx.baselineCommit, git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase());
  } finally { close(); }
});

// ── claim atomicity (ownership persisted WITH the claim) ─────────────────────

test('claim hook: ownership record + lifecycle row land in the SAME claim; branch keyed on row id', () => {
  const { repo, db, close } = fixture();
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9001, 'canary', 'pending', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: ctx.canonicalRef, baselineCommit: ctx.baselineCommit });
    const result = claimFixturePrompt(db, 9001, { source: 'test', isolationClaimHook: hook });
    assert.equal(result.ok, true);
    const row = db.prepare('SELECT status, metadata FROM prompts WHERE id = 9001').get();
    assert.equal(row.status, 'launching');
    const ownership = JSON.parse(row.metadata).worktreeRunOwnership;
    assert.equal(ownership.runBranch, 'run/q9001');
    assert.equal(ownership.baselineCommit, ctx.baselineCommit);
    assert.equal(ownership.canonicalRef, 'refs/heads/master');
    assert.equal(resolve(ownership.worktreePath), resolve(runWorktreePathForRow(repo, 9001)));
    const lifecycle = getRunLifecycle(db, 9001);
    assert.equal(lifecycle.state, RUN_LIFECYCLE_STATES.PROVISIONING);
    assert.equal(lifecycle.slug, 'canary');
  } finally { close(); }
});

test('claim hook failure ROLLS BACK the claim — row stays claimable, no partial ownership evidence', () => {
  const { db, close } = fixture();
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9002, 'canary', 'pending', '{}')").run();
    const result = claimFixturePrompt(db, 9002, {
      source: 'test',
      isolationClaimHook: () => { throw new Error('synthetic hook failure'); },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'isolation-claim-hook-failed');
    const row = db.prepare('SELECT status, metadata, claimed_by FROM prompts WHERE id = 9002').get();
    assert.equal(row.status, 'pending', 'claim must be rolled back');
    assert.equal(JSON.parse(row.metadata).worktreeRunOwnership, undefined);
    assert.equal(getRunLifecycle(db, 9002), null);
  } finally { close(); }
});

test('claim hook skips sandbox/coordinator rows — their isolation surface wins', () => {
  const { repo, db, close } = fixture();
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata, coordinator_id) VALUES (9003, 'canary', 'pending', '{}', 77)").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: ctx.canonicalRef, baselineCommit: ctx.baselineCommit });
    const result = claimFixturePrompt(db, 9003, { source: 'test', isolationClaimHook: hook });
    assert.equal(result.ok, true);
    const row = db.prepare('SELECT metadata FROM prompts WHERE id = 9003').get();
    assert.equal(JSON.parse(row.metadata).worktreeRunOwnership, undefined);
    assert.equal(getRunLifecycle(db, 9003), null);
  } finally { close(); }
});

// ── provisioning ─────────────────────────────────────────────────────────────

test('provisionRunWorktree: worktree at pinned baseline, owner marker, lifecycle → ready; canonical checkout untouched', () => {
  const { repo, db, close } = fixture();
  try {
    // Human dirt in the canonical checkout (acceptance test 4 flavor).
    writeFileSync(join(repo, 'human-wip.txt'), 'uncommitted human work\n');
    const headBefore = git(repo, ['rev-parse', 'HEAD']);

    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9010, 'canary', 'pending', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: ctx.canonicalRef, baselineCommit: ctx.baselineCommit });
    claimFixturePrompt(db, 9010, { source: 'test', isolationClaimHook: hook });
    const ownership = getRunLifecycle(db, 9010).ownership;

    const { worktreePath } = provisionRunWorktree({ db, projectRoot: repo, ownership });
    assert.ok(existsSync(worktreePath));
    assert.equal(git(worktreePath, ['rev-parse', 'HEAD']).toLowerCase(), ctx.baselineCommit);
    assert.equal(git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'run/q9010');
    const marker = JSON.parse(readFileSync(join(worktreePath, RUN_OWNER_MARKER), 'utf8'));
    assert.equal(marker.queueRowId, 9010);
    assert.equal(getRunLifecycle(db, 9010).state, RUN_LIFECYCLE_STATES.READY);

    // Canonical checkout byte-for-byte unaffected.
    assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore);
    assert.equal(readFileSync(join(repo, 'human-wip.txt'), 'utf8'), 'uncommitted human work\n');
    assert.match(git(repo, ['status', '--porcelain']), /human-wip\.txt/);

    // Re-provision must refuse: path already exists.
    assert.throws(() => provisionRunWorktree({ db, projectRoot: repo, ownership }), /already exists/);
  } finally { close(); }
});

test('provisionRunWorktree: pre-existing empty run branch is retired inline and provisioning continues', () => {
  const { repo, db, close } = fixture();
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9011, 'canary', 'pending', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: ctx.canonicalRef, baselineCommit: ctx.baselineCommit });
    claimFixturePrompt(db, 9011, { source: 'test', isolationClaimHook: hook });
    git(repo, ['branch', 'run/q9011']);
    const provisioned = provisionRunWorktree({ db, projectRoot: repo, ownership: getRunLifecycle(db, 9011).ownership });
    assert.equal(existsSync(provisioned.worktreePath), true);
    assert.equal(git(repo, ['rev-parse', 'refs/heads/run/q9011']), ctx.baselineCommit);
  } finally { close(); }
});

test('dependency provisioning: none/pool are no-ops here; copy-on-write is unavailable; install runs typed commands', () => {
  assert.deepEqual(provisionRunDependencies({ worktreeConfig: { dependencyMode: 'none' }, worktreePath: '.' }), { mode: 'none', ran: false });
  assert.deepEqual(provisionRunDependencies({ worktreeConfig: { dependencyMode: 'pool' }, worktreePath: '.' }), { mode: 'pool', ran: false });
  assert.throws(() => provisionRunDependencies({ worktreeConfig: { dependencyMode: 'copy-on-write' }, worktreePath: '.' }), /unavailable/);
  const calls = [];
  const okSpawn = (command, args, opts) => { calls.push({ command, args, cwd: opts.cwd, shell: opts.shell }); return { status: 0 }; };
  const out = provisionRunDependencies({
    worktreeConfig: { dependencyMode: 'install', provision: { command: 'npm', args: ['ci', '--ignore-scripts'], timeoutMs: 5000 } },
    worktreePath: '/tmp/wt',
    spawnImpl: okSpawn,
  });
  assert.deepEqual(out, { mode: 'install', ran: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, process.platform === 'win32' ? 'cmd.exe' : 'npm');
  if (process.platform === 'win32') assert.deepEqual(calls[0].args.slice(0, 5), ['/d', '/s', '/c', 'npm', 'ci']);
  assert.equal(calls[0].shell, false, 'typed command must never go through a shell');
  const failSpawn = () => ({ status: 1, stderr: 'ERESOLVE' });
  assert.throws(() => provisionRunDependencies({
    worktreeConfig: { dependencyMode: 'install', provision: { command: 'npm', args: ['ci'], timeoutMs: 5000 } },
    worktreePath: '/tmp/wt',
    spawnImpl: failSpawn,
  }), /dependency provision failed/);
});

// ── failure modes (NO silent fallback — spec failure condition) ──────────────

test('classifyProvisioningFailure: row-scoped bounded retry — never a project pause, never a fallback', () => {
  const classified = classifyProvisioningFailure('required', new Error('disk full'));
  assert.equal(classified.action, 'retry-row');
  assert.equal(classified.state, 'WORKTREE_PROVISIONING_RETRY');
  assert.equal(classified.retryable, true);
  assert.match(classified.headline, /queue stays available/i);
  assert.equal(classified.detail, 'disk full');

  // Mode argument is legacy — every value classifies identically.
  for (const mode of ['required', 'preferred', 'disabled', undefined]) {
    const c = classifyProvisioningFailure(mode, 'x');
    assert.equal(c.action, 'retry-row');
    assert.ok(!/fallback|shared-tree execution allowed/i.test(c.action), 'no classification may execute in the shared tree');
  }
});

test('acceptance 9: provisioning fails → row released for bounded retry; no worktree, canonical untouched', async () => {
  const { repo, db, close } = fixture();
  try {
    const headBefore = git(repo, ['rev-parse', 'HEAD']);
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9020, 'canary', 'pending', '{}')").run();
    // Bogus (well-formed, nonexistent) baseline makes `git worktree add` fail.
    const hook = makeIsolationClaimHook({
      slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master',
      baselineCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    });
    const claim = claimFixturePrompt(db, 9020, { source: 'test', isolationClaimHook: hook });
    assert.equal(claim.ok, true);
    const ownership = getRunLifecycle(db, 9020).ownership;
    let provisioningError = null;
    try { provisionRunWorktree({ db, projectRoot: repo, ownership }); } catch (err) { provisioningError = err; }
    assert.ok(provisioningError, 'provisioning must fail');

    const classified = classifyProvisioningFailure('required', provisioningError);
    assert.equal(classified.action, 'retry-row');

    // The failure path the server runs: cleanup-pending → cleanup → cleaned.
    transitionRunLifecycle(db, 9020, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { cleanupError: classified.detail, force: true });
    const cleanup = await cleanupRunWorktree({ db, projectRoot: repo, queueRowId: 9020, ownerIsLive: () => false });
    assert.equal(cleanup.ok, true);
    assert.equal(getRunLifecycle(db, 9020).state, RUN_LIFECYCLE_STATES.CLEANED);

    assert.equal(existsSync(ownership.worktreePath), false, 'no worktree may remain');
    assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, 'canonical checkout untouched');
  } finally { close(); }
});

test('pre-registration failure retires an unchanged run branch and permits the same row to provision again', async () => {
  const { repo, db, close } = fixture('wt-iso-unregistered-retry-');
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9021, 'canary', 'pending', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({
      slug: 'canary',
      projectRoot: repo,
      canonicalRef: ctx.canonicalRef,
      baselineCommit: ctx.baselineCommit,
    });
    assert.equal(claimFixturePrompt(db, 9021, { source: 'test', isolationClaimHook: hook }).ok, true);
    const firstOwnership = getRunLifecycle(db, 9021).ownership;
    provisionRunWorktree({ db, projectRoot: repo, ownership: firstOwnership });
    transitionRunLifecycle(db, 9021, RUN_LIFECYCLE_STATES.RUNNING);

    const retired = await retireUnregisteredRunOwnership({
      db,
      projectRoot: repo,
      queueRowId: 9021,
      worktreeConfig: worktreeConfigForProject(projectEntry()),
      ownerIsLive: () => false,
    });
    assert.equal(retired.ok, true);
    assert.equal(retired.branchDeleted, true);
    assert.equal(git(repo, ['branch', '--list', firstOwnership.runBranch]), '');
    assert.equal(existsSync(firstOwnership.worktreePath), false);
    const retiredMetadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 9021').get().metadata);
    assert.equal(retiredMetadata.worktreeRunOwnership, undefined);
    assert.equal(retiredMetadata.worktreeRunIsolation, undefined);

    db.prepare(`UPDATE prompts
      SET status = 'pending', claimed_by = NULL, launch_attempt_id = NULL,
          launch_state = NULL, started_at = NULL
      WHERE id = 9021`).run();
    db.prepare("UPDATE prompt_launch_attempts SET state = 'launch_abandoned', intended_outcome = 'launch_abandoned' WHERE queue_row_id = 9021 AND state IN ('claimed', 'settling')").run();
    const retryClaim = claimFixturePrompt(db, 9021, { source: 'retry-test', isolationClaimHook: hook });
    assert.equal(retryClaim.ok, true, JSON.stringify(retryClaim));
    const retryOwnership = getRunLifecycle(db, 9021).ownership;
    assert.notEqual(retryOwnership.runToken, firstOwnership.runToken);
    assert.equal(provisionRunWorktree({ db, projectRoot: repo, ownership: retryOwnership }).worktreePath, retryOwnership.worktreePath);
  } finally { close(); }
});

test('absent pre-provision ownership retires without recovery evidence and fences a replaced attempt', async () => {
  const { repo, db, close } = fixture('wt-iso-absent-noop-');
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (90211, 'canary', 'pending', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({
      slug: 'canary', projectRoot: repo, canonicalRef: ctx.canonicalRef, baselineCommit: ctx.baselineCommit,
    });
    assert.equal(claimFixturePrompt(db, 90211, { source: 'test', isolationClaimHook: hook }).ok, true);
    const ownership = getRunLifecycle(db, 90211).ownership;
    assert.equal(existsSync(ownership.worktreePath), false, 'crash injection point is before git worktree add');

    const retired = await retireUnregisteredRunOwnership({
      db, projectRoot: repo, queueRowId: 90211, ownerIsLive: () => false,
    });
    assert.deepEqual(retired, { ok: true, retired: true, absentNoop: true });
    assert.equal(getRunLifecycle(db, 90211).state, RUN_LIFECYCLE_STATES.CLEANED);
    assert.equal(JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 90211').get().metadata).worktreeRunOwnership, undefined);
    assert.equal(git(repo, ['for-each-ref', 'refs/orbit/recovery/']), '');
    assert.equal(existsSync(join(repo, '.orbit', 'salvage')), false);

    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (90212, 'canary', 'pending', '{}')").run();
    assert.equal(claimFixturePrompt(db, 90212, { source: 'test', isolationClaimHook: hook }).ok, true);
    const original = getRunLifecycle(db, 90212).ownership;
    const replaced = { ...original, runToken: 'run-replaced-attempt' };
    db.prepare('UPDATE worktree_run_lifecycle SET ownership_json = ? WHERE queue_row_id = 90212').run(JSON.stringify(replaced));
    const fenced = await retireUnregisteredRunOwnership({
      db, projectRoot: repo, queueRowId: 90212, ownerIsLive: () => false,
    });
    assert.equal(fenced.retired, false);
    assert.match(fenced.error, /attempt-fence-mismatch/);
  } finally { close(); }
});

test('pre-registration retirement salvages a moved run branch and releases retry ownership', async () => {
  const { repo, db, close } = fixture('wt-iso-unregistered-evidence-');
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9022, 'canary', 'pending', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({
      slug: 'canary',
      projectRoot: repo,
      canonicalRef: ctx.canonicalRef,
      baselineCommit: ctx.baselineCommit,
    });
    assert.equal(claimFixturePrompt(db, 9022, { source: 'test', isolationClaimHook: hook }).ok, true);
    const ownership = getRunLifecycle(db, 9022).ownership;
    provisionRunWorktree({ db, projectRoot: repo, ownership });
    transitionRunLifecycle(db, 9022, RUN_LIFECYCLE_STATES.RUNNING);
    writeFileSync(join(ownership.worktreePath, 'unexpected.txt'), 'preserve me\n');
    git(ownership.worktreePath, ['add', '--', 'unexpected.txt']);
    git(ownership.worktreePath, ['commit', '-m', 'unexpected pre-registration evidence']);

    const retired = await retireUnregisteredRunOwnership({
      db,
      projectRoot: repo,
      queueRowId: 9022,
      worktreeConfig: worktreeConfigForProject(projectEntry()),
      ownerIsLive: () => false,
    });
    assert.equal(retired.ok, true);
    assert.match(retired.branchSalvaged, /^salvage\/q9022-/);
    assert.equal(git(repo, ['branch', '--list', ownership.runBranch]), '');
    assert.notEqual(git(repo, ['branch', '--list', retired.branchSalvaged]), '');
    assert.equal(getRunLifecycle(db, 9022).state, RUN_LIFECYCLE_STATES.CLEANED);
    assert.equal(JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 9022').get().metadata).worktreeRunOwnership, undefined);
  } finally { close(); }
});

// ── cwd routing ──────────────────────────────────────────────────────────────

test('chooseExecutionRoot: isolated run worktree beats the shared root, loses to AGY/sandbox/coordinator', () => {
  const base = { projectRoot: 'C:/proj' };
  assert.equal(chooseExecutionRoot({ ...base }), 'C:/proj');
  assert.equal(chooseExecutionRoot({ ...base, isolatedRunWorktree: 'C:/proj/.worktrees/run-q5' }), 'C:/proj/.worktrees/run-q5');
  assert.equal(chooseExecutionRoot({ ...base, isolatedRunWorktree: 'iso', coordinatorOverride: 'coord' }), 'coord');
  assert.equal(chooseExecutionRoot({ ...base, isolatedRunWorktree: 'iso', sandboxWorktree: 'sand' }), 'sand');
  assert.equal(chooseExecutionRoot({ ...base, isolatedRunWorktree: 'iso', antigravityWorktree: 'agy' }), 'agy');
});

test('isRunWorktreePath: matches only <root>/.worktrees/run-q<digits>, optionally row-scoped', () => {
  const root = 'C:\\proj';
  assert.equal(isRunWorktreePath(root, 'C:\\proj\\.worktrees\\run-q123'), true);
  assert.equal(isRunWorktreePath(root, 'C:\\proj\\.worktrees\\run-q123', 123), true);
  assert.equal(isRunWorktreePath(root, 'C:\\proj\\.worktrees\\run-q123', 124), false);
  assert.equal(isRunWorktreePath(root, 'C:\\proj\\.worktrees\\coord-1-sub-2'), false);
  assert.equal(isRunWorktreePath(root, 'C:\\proj'), false);
  assert.equal(isRunWorktreePath(root, 'C:\\other\\.worktrees\\run-q123'), false);
  assert.equal(isRunWorktreePath(root, 'C:\\proj\\.worktrees\\run-qx'), false);
});

// An isolated run executes in a per-row worktree OR a dependency-pool slot.
// Finalization asks "is this cwd a tree Orbit provisioned for this run?" — when
// that question only recognized the per-row shape, every pooled run's commit
// was adjudicated `reported-commit-not-found` and integration deadlocked.
test('isDependencyPoolSlotPath: matches only <root>/.worktrees/dependency-pool/slot-<n> in range', () => {
  const root = 'C:\\proj';
  assert.equal(isDependencyPoolSlotPath(root, 'C:\\proj\\.worktrees\\dependency-pool\\slot-1'), true);
  assert.equal(isDependencyPoolSlotPath(root, `C:\\proj\\.worktrees\\dependency-pool\\slot-${DEPENDENCY_POOL_SIZE}`), true);
  // The path validator tracks the configuration CEILING, not the default depth.
  // A project may set worktree.canarySlots above the default, and those slots
  // must still read as managed pool paths or cleanup treats them as strays.
  assert.equal(isDependencyPoolSlotPath(root, `C:\\proj\\.worktrees\\dependency-pool\\slot-${DEPENDENCY_POOL_MAX_SLOTS}`), true);
  assert.equal(isDependencyPoolSlotPath(root, `C:\\proj\\.worktrees\\dependency-pool\\slot-${DEPENDENCY_POOL_MAX_SLOTS + 1}`), false);
  assert.equal(isDependencyPoolSlotPath(root, 'C:\\proj\\.worktrees\\dependency-pool\\slot-0'), false);
  assert.equal(isDependencyPoolSlotPath(root, 'C:\\proj\\.worktrees\\dependency-pool\\slot-x'), false);
  assert.equal(isDependencyPoolSlotPath(root, 'C:\\proj\\.worktrees\\run-q123'), false);
  assert.equal(isDependencyPoolSlotPath(root, 'C:\\other\\.worktrees\\dependency-pool\\slot-1'), false);
});

test('isManagedRunTreePath: accepts BOTH provisioned shapes; pool slots are not row-scoped', () => {
  const root = 'C:\\proj';
  const slot = 'C:\\proj\\.worktrees\\dependency-pool\\slot-1';
  assert.equal(isManagedRunTreePath(root, 'C:\\proj\\.worktrees\\run-q123', 123), true);
  assert.equal(isManagedRunTreePath(root, slot), true);
  // The pool slot carries no row id in its path (ownership lives in the pool
  // owner marker), so a row-scoped query must still accept it.
  assert.equal(isManagedRunTreePath(root, slot, 148), true);
  assert.equal(isManagedRunTreePath(root, 'C:\\proj\\.worktrees\\coord-1-sub-2'), false);
  assert.equal(isManagedRunTreePath(root, 'C:\\proj'), false);
});

// ── lifecycle + cleanup states ───────────────────────────────────────────────

test('transitionRunLifecycle validates transitions (contract table); invalid transition throws', () => {
  const { repo, db, close } = fixture();
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9030, 'canary', 'pending', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: ctx.canonicalRef, baselineCommit: ctx.baselineCommit });
    claimFixturePrompt(db, 9030, { source: 'test', isolationClaimHook: hook });
    assert.equal(getRunLifecycle(db, 9030).state, 'provisioning');
    assert.throws(() => transitionRunLifecycle(db, 9030, RUN_LIFECYCLE_STATES.INTEGRATED), /invalid transition/);
    transitionRunLifecycle(db, 9030, RUN_LIFECYCLE_STATES.READY);
    transitionRunLifecycle(db, 9030, RUN_LIFECYCLE_STATES.RUNNING);
    assert.equal(getRunLifecycle(db, 9030).state, 'running');
  } finally { close(); }
});

test('cleanup: authorized removal terminalizes even while its preserved run branch remains', async () => {
  const { repo, db, close } = fixture();
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9031, 'canary', 'failed', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: ctx.canonicalRef, baselineCommit: ctx.baselineCommit });
    // Manually invoke the hook (row already terminal — simulating a finished run).
    hook(db, 9031);
    const ownership = getRunLifecycle(db, 9031).ownership;
    provisionRunWorktree({ db, projectRoot: repo, ownership });

    // Simulate a held file lock: every mutating git call fails.
    const lockedGit = (cwd, args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'remove') return { ok: false, status: 1, stdout: '', stderr: 'Permission denied (simulated Windows lock)', error: null };
      return { ok: true, status: 0, stdout: cwd && args[0] === 'worktree' && args[1] === 'list' ? `worktree ${ownership.worktreePath}` : '', stderr: '', error: null };
    };
    const locked = await cleanupRunWorktree({ db, projectRoot: repo, queueRowId: 9031, attempts: 2, initialBackoffMs: 1, runGit: lockedGit, ownerIsLive: () => false });
    assert.equal(locked.ok, false);
    assert.equal(locked.cleanupPending, true);
    const pending = getRunLifecycle(db, 9031);
    assert.equal(pending.state, RUN_LIFECYCLE_STATES.CLEANUP_PENDING);
    assert.match(pending.cleanup_error, /simulated Windows lock/);
    assert.ok(existsSync(ownership.worktreePath), 'locked worktree must not be force-deleted');

    // Lock released — real git succeeds now.
    const retried = await cleanupRunWorktree({ db, projectRoot: repo, queueRowId: 9031, ownerIsLive: () => false });
    assert.equal(retried.ok, true);
    assert.equal(getRunLifecycle(db, 9031).state, RUN_LIFECYCLE_STATES.CLEANED);
    assert.equal(existsSync(ownership.worktreePath), false);
    // The run branch is preservation evidence, not evidence that the removed
    // worktree remains live.
    git(repo, ['show-ref', '--verify', 'refs/heads/run/q9031']);
  } finally { close(); }
});

test('acceptance 10: sweep reaps a dead-owner worktree ONLY after liveness + terminal-row checks', async () => {
  const { repo, db, close } = fixture();
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9040, 'canary', 'running', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: ctx.canonicalRef, baselineCommit: ctx.baselineCommit });
    hook(db, 9040);
    const ownership = getRunLifecycle(db, 9040).ownership;
    provisionRunWorktree({ db, projectRoot: repo, ownership });
    transitionRunLifecycle(db, 9040, RUN_LIFECYCLE_STATES.RUNNING);
    const roots = { canary: repo };

    // 1. Owner process alive → never touched, regardless of anything else.
    const live = await sweepRunWorktrees({ db, projectRootsBySlug: roots, minAgeMs: 0, ownerIsLive: () => true });
    assert.deepEqual(live.reaped, []);
    assert.deepEqual(live.skippedLive, [9040]);
    assert.ok(existsSync(ownership.worktreePath));

    // 2. Owner dead but queue row still active → deferred, not deleted.
    const activeRow = await sweepRunWorktrees({ db, projectRootsBySlug: roots, minAgeMs: 0, ownerIsLive: () => false });
    assert.deepEqual(activeRow.reaped, []);
    assert.deepEqual(activeRow.deferred, [9040]);
    assert.ok(existsSync(ownership.worktreePath));

    // 3. Owner dead AND row terminal → reaped; branch preserved.
    db.prepare("UPDATE prompts SET status = 'failed' WHERE id = 9040").run();
    const reap = await sweepRunWorktrees({ db, projectRootsBySlug: roots, minAgeMs: 0, ownerIsLive: () => false });
    assert.deepEqual(reap.reaped, [9040]);
    assert.equal(existsSync(ownership.worktreePath), false);
    assert.equal(getRunLifecycle(db, 9040).state, RUN_LIFECYCLE_STATES.CLEANED);
    git(repo, ['show-ref', '--verify', 'refs/heads/run/q9040']);
  } finally { close(); }
});

test('sweep bounds a stale waiting provisioning lifecycle and retires its unstarted ownership', async () => {
  const { repo, db, close } = fixture('wt-iso-stale-provisioning-');
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9045, 'canary', 'waiting', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({
      slug: 'canary', projectRoot: repo, canonicalRef: ctx.canonicalRef, baselineCommit: ctx.baselineCommit,
    });
    const ownership = hook(db, 9045);
    db.prepare("UPDATE worktree_run_lifecycle SET owner_pid = NULL, owner_process_started_at = NULL, updated_at = '2000-01-01T00:00:00.000Z' WHERE queue_row_id = 9045").run();

    const swept = await sweepRunWorktrees({
      db,
      projectRootsBySlug: { canary: repo },
      minAgeMs: 60_000,
      now: Date.parse('2000-01-01T00:02:00.000Z'),
      ownerIsLive: () => false,
    });
    assert.deepEqual(swept.reaped, [9045]);
    assert.equal(getRunLifecycle(db, 9045).state, RUN_LIFECYCLE_STATES.CLEANED);
    assert.equal(JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 9045').get().metadata).worktreeRunOwnership, undefined);
    assert.equal(existsSync(ownership.worktreePath), false);
  } finally { close(); }
});

test('startup sweep retires legacy retry ownership that was already marked cleaned', async () => {
  const { repo, db, close } = fixture('wt-iso-sweep-retry-');
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9041, 'canary', 'pending', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({
      slug: 'canary',
      projectRoot: repo,
      canonicalRef: ctx.canonicalRef,
      baselineCommit: ctx.baselineCommit,
    });
    assert.equal(claimFixturePrompt(db, 9041, { source: 'test', isolationClaimHook: hook }).ok, true);
    const ownership = getRunLifecycle(db, 9041).ownership;
    provisionRunWorktree({ db, projectRoot: repo, ownership });
    transitionRunLifecycle(db, 9041, RUN_LIFECYCLE_STATES.CLEANED, { force: true });
    db.prepare("UPDATE prompts SET status = 'retrying', claimed_by = NULL WHERE id = 9041").run();

    const swept = await sweepRunWorktrees({
      db,
      projectRootsBySlug: { canary: repo },
      worktreeConfigsBySlug: { canary: worktreeConfigForProject(projectEntry()) },
      minAgeMs: 0,
      ownerIsLive: () => false,
    });
    assert.deepEqual(swept.reaped, [9041]);
    assert.equal(existsSync(ownership.worktreePath), false);
    assert.equal(git(repo, ['branch', '--list', ownership.runBranch]), '');
    const metadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 9041').get().metadata);
    assert.equal(metadata.worktreeRunOwnership, undefined);
  } finally { close(); }
});

test('startup sweep immediately retires a fresh retry owner before queue dispatch can reclaim it', async () => {
  const { repo, db, close } = fixture('wt-iso-sweep-fresh-retry-');
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9042, 'canary', 'pending', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({
      slug: 'canary',
      projectRoot: repo,
      canonicalRef: ctx.canonicalRef,
      baselineCommit: ctx.baselineCommit,
    });
    assert.equal(claimFixturePrompt(db, 9042, { source: 'test', isolationClaimHook: hook }).ok, true);
    const ownership = getRunLifecycle(db, 9042).ownership;
    provisionRunWorktree({ db, projectRoot: repo, ownership });
    transitionRunLifecycle(db, 9042, RUN_LIFECYCLE_STATES.CLEANED, { force: true });
    db.prepare("UPDATE prompts SET status = 'retrying', claimed_by = NULL WHERE id = 9042").run();

    const swept = await sweepRunWorktrees({
      db,
      projectRootsBySlug: { canary: repo },
      worktreeConfigsBySlug: { canary: worktreeConfigForProject(projectEntry()) },
      ownerIsLive: () => false,
    });
    assert.deepEqual(swept.reaped, [9042], 'fresh retry ownership must bypass the normal age grace');
    assert.equal(existsSync(ownership.worktreePath), false);
    assert.equal(git(repo, ['branch', '--list', ownership.runBranch]), '');
  } finally { close(); }
});

test('sweep retains RECOVERY_REQUIRED rows without repeating Git preservation and logs aggregate timing', async () => {
  const { repo, db, close } = fixture('wt-iso-sweep-recovery-required-');
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9044, 'canary', 'failed', '{}')").run();
    ensureRunLifecycleSchema(db);
    db.prepare(`INSERT INTO worktree_run_lifecycle
      (queue_row_id, slug, state, ownership_json, cleanup_error, created_at, updated_at)
      VALUES (9044, 'canary', 'cleanup-pending', '{}',
        'RECOVERY_REQUIRED: retained for explicit review.',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run();
    let gitCalls = 0;
    let ownerChecks = 0;
    const logs = [];

    const swept = await sweepRunWorktrees({
      db,
      projectRootsBySlug: { canary: repo },
      minAgeMs: 0,
      runGit: () => { gitCalls += 1; throw new Error('known recovery failure must not retry Git'); },
      ownerIsLive: () => { ownerChecks += 1; return false; },
      log: line => logs.push(line),
    });

    assert.deepEqual(swept.reaped, []);
    assert.deepEqual(swept.deferred, [9044]);
    assert.deepEqual(swept.recoveryBlocked, [9044]);
    assert.equal(gitCalls, 0);
    assert.equal(ownerChecks, 0);
    assert.equal(swept.timing.selectedCount, 1);
    assert.equal(swept.timing.slowestSlug, 'canary');
    assert.equal(swept.timing.slowestQueueRowId, 9044);
    assert.match(logs.at(-1), /sweep timing selected=1 total=\d+ms max=\d+ms slowest=canary\/q9044/);
    assert.equal(getRunLifecycle(db, 9044).state, RUN_LIFECYCLE_STATES.CLEANUP_PENDING);
  } finally { close(); }
});

test('capacity sweep retires a pending row whose stale lifecycle owner is the live Orbit server', async () => {
  const { repo, db, close } = fixture('wt-iso-sweep-server-owner-');
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (9043, 'canary', 'pending', '{}')").run();
    const ctx = claimCtxFor(repo);
    const hook = makeIsolationClaimHook({
      slug: 'canary',
      projectRoot: repo,
      canonicalRef: ctx.canonicalRef,
      baselineCommit: ctx.baselineCommit,
    });
    assert.equal(claimFixturePrompt(db, 9043, { source: 'test', isolationClaimHook: hook }).ok, true);
    const ownership = getRunLifecycle(db, 9043).ownership;
    provisionRunWorktree({ db, projectRoot: repo, ownership });
    transitionRunLifecycle(db, 9043, RUN_LIFECYCLE_STATES.RUNNING);
    bindRunOwnerProcess(db, 9043, process.pid);
    db.prepare(`UPDATE prompts
      SET status = 'pending', claimed_by = NULL, owner_pid = 0
      WHERE id = 9043`).run();

    const swept = await sweepRunWorktrees({
      db,
      projectRootsBySlug: { canary: repo },
      worktreeConfigsBySlug: { canary: worktreeConfigForProject(projectEntry()) },
      ownerIsLive: pid => Number(pid) === process.pid,
    });

    assert.deepEqual(swept.reaped, [9043]);
    assert.equal(getRunLifecycle(db, 9043).state, RUN_LIFECYCLE_STATES.CLEANED);
    assert.equal(existsSync(ownership.worktreePath), false);
  } finally { close(); }
});

// ── cap counting ─────────────────────────────────────────────────────────────

test('countCapWorktrees counts in-flight runs only; finished runs never hold a slot', () => {
  const { db, close } = fixture();
  try {
    ensureRunLifecycleSchema(db);
    const insert = db.prepare(`
      INSERT INTO worktree_run_lifecycle (queue_row_id, slug, state, ownership_json, owner_pid, created_at, updated_at)
      VALUES (?, 'canary', ?, '{}', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
    `);
    const row = db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'canary', ?, '{}')");
    // Rows 1 and 2 are genuinely in flight (live queue row, live owner).
    row.run(1, 'launching'); insert.run(1, 'provisioning', process.pid);
    row.run(2, 'running'); insert.run(2, 'running', process.pid);
    // Rows 3-5 are finished work in various stages of tidy-up.
    row.run(3, 'failed'); insert.run(3, 'cleanup-pending', process.pid);
    row.run(4, 'completed'); insert.run(4, 'cleaned', process.pid);
    row.run(5, 'completed'); insert.run(5, 'integrated', process.pid);
    assert.equal(countCapWorktrees(db, 'canary'), 2);
    // A hundred rows of residue still leave every slot free.
    for (let i = 100; i < 200; i += 1) { row.run(i, 'failed'); insert.run(i, 'cleanup-pending', process.pid); }
    assert.equal(countCapWorktrees(db, 'canary'), 2);
    const reason = buildCapacityPauseReason({ slug: 'canary', capCount: 3, maxWorktrees: 3 });
    assert.equal(reason.type, 'worktree-capacity');
    assert.match(reason.headline, /paused/i);
  } finally { close(); }
});

test('countCapWorktrees is vocabulary-proof: the stored lifecycle state is not an input', () => {
  const { db, close } = fixture();
  try {
    ensureRunLifecycleSchema(db);
    const insert = db.prepare(`
      INSERT INTO worktree_run_lifecycle (queue_row_id, slug, state, ownership_json, owner_pid, created_at, updated_at)
      VALUES (?, 'canary', ?, '{}', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
    `);
    const row = db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'canary', ?, '{}')");
    // MEASURED 2026-08-17: four runs whose queue rows were still `running`
    // carried a lifecycle state of `cleanup-pending`, so a state-list cap of 3
    // counted ZERO and never bit. The same undercount would appear the instant
    // the writers drifted to a state the list did not name, so the gate must
    // count these regardless of what the column says.
    row.run(1, 'running'); insert.run(1, 'cleanup-pending', process.pid);
    row.run(2, 'running'); insert.run(2, 'a-state-no-vocabulary-declares', process.pid);
    row.run(3, 'awaiting_input'); insert.run(3, 'cleaned', process.pid);
    assert.equal(countCapWorktrees(db, 'canary'), 3);
    // And a dead owner frees the slot even from a state the old list counted.
    assert.equal(countCapWorktrees(db, 'canary', { isAlive: () => false }), 0);
  } finally { close(); }
});
