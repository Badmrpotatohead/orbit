import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  ANTIGRAVITY_CLAIM_STATES,
  cleanupAntigravityWorktree,
  integrateAntigravityRun,
  provisionAntigravityWorktree,
  reapAntigravityRunWorktrees,
  reserveAntigravityRunClaim,
} from '../src/antigravity-isolation.js';
import { claimPromptForRunnerWithDb } from '../src/queue.js';

const PROJECT_ROOT = resolve('.');
const TEST_ROOT = join(PROJECT_ROOT, '.orbit-tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args, env = {}) {
  const childEnv = { ...process.env };
  delete childEnv.GIT_INDEX_FILE;
  delete childEnv.ORBIT_RUN_TOKEN;
  delete childEnv.ORBIT_RUN_STATE_DIR;
  delete childEnv.ORBIT_RUN_LINEAGE_DIR;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete childEnv[`GIT_CONFIG_KEY_${i}`];
    delete childEnv[`GIT_CONFIG_VALUE_${i}`];
  }
  delete childEnv.GIT_CONFIG_COUNT;
  Object.assign(childEnv, env);
  const result = spawnSync('git', args, {
    cwd,
    env: childEnv,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
  });
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function fixture() {
  const root = mkdtempSync(join(TEST_ROOT, 'agy-5421-'));
  const repo = join(root, 'repo');
  const sandboxes = join(root, 'sandboxes');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  writeFileSync(join(repo, 'shared.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt', 'shared.txt']);
  git(repo, ['commit', '-m', 'base']);

  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
      sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
      claimed_by TEXT, launch_attempt_id TEXT, expected_worktree TEXT,
      launch_state TEXT, lease_started_at TEXT, source_queue_id INTEGER,
      launch_stage TEXT, launch_stage_started_at TEXT,
      launch_stage_deadline_at TEXT, launch_stage_reason TEXT,
      started_at TEXT, owner_pid INTEGER, owner_session_id TEXT,
      state_entered_at TEXT, state_deadline_at TEXT, next_recheck_at TEXT,
      error TEXT, stderr TEXT
    );
    CREATE TABLE subtasks (queue_entry_id INTEGER, worktree TEXT);
  `);
  const close = async () => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, sandboxes, db, close };
}

function addPrompt(db, id, status = 'launching') {
  db.prepare('INSERT INTO prompts (id, project, status, metadata) VALUES (?, ?, ?, ?)').run(id, 'orbit-test', status, '{}');
}

function initializeIsolatedIndex(worktree, indexPath) {
  git(worktree, ['read-tree', 'HEAD'], { GIT_INDEX_FILE: indexPath });
}

function runFakeAgent({ worktree, indexPath, filename, content, subject }) {
  const indexProofFile = `${filename}.child-index.txt`;
  const script = [
    "const {spawnSync}=require('node:child_process');",
    "const {writeFileSync}=require('node:fs');",
    `writeFileSync(${JSON.stringify(filename)}, ${JSON.stringify(content)});`,
    "const child=spawnSync('git',['rev-parse','--git-path','index'],{encoding:'utf8',env:process.env});",
    "if(child.status!==0) process.exit(11);",
    `writeFileSync(${JSON.stringify(indexProofFile)},child.stdout.trim());`,
  ].join('');
  const env = { ...process.env, GIT_INDEX_FILE: indexPath };
  delete env.ORBIT_RUN_TOKEN;
  delete env.ORBIT_RUN_STATE_DIR;
  delete env.ORBIT_RUN_LINEAGE_DIR;
  const configCount = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete env[`GIT_CONFIG_KEY_${i}`];
    delete env[`GIT_CONFIG_VALUE_${i}`];
  }
  delete env.GIT_CONFIG_COUNT;
  const fake = spawnSync(process.execPath, ['-e', script], { cwd: worktree, env, encoding: 'utf8', windowsHide: true });
  assert.equal(fake.status, 0, fake.stderr);
  git(worktree, ['add', '--', filename, indexProofFile], env);
  git(worktree, ['commit', '-m', subject], env);
  assert.equal(resolve(readFileSync(join(worktree, indexProofFile), 'utf8').trim()), resolve(indexPath));
}

test('atomic queue claim enforces max_parallel inside the compare-and-set', () => {
  const f = fixture();
  try {
    addPrompt(f.db, 1, 'pending');
    addPrompt(f.db, 2, 'pending');
    addPrompt(f.db, 3, 'pending');
    let occupied = 0;
    const capacityAuthority = {
      hasCapacity: () => ({ allowed: occupied < 2, reason: 'live-project-capacity' }),
      reserve: () => { occupied += 1; },
    };
    assert.equal(claimPromptForRunnerWithDb(f.db, 1, { source: 'queue-runner', maxParallel: 2, capacityAuthority }).ok, true);
    assert.equal(claimPromptForRunnerWithDb(f.db, 2, { source: 'on-exit', maxParallel: 2, capacityAuthority }).ok, true);
    const third = claimPromptForRunnerWithDb(f.db, 3, { source: 'queue-runner', maxParallel: 2, capacityAuthority });
    assert.equal(third.ok, false);
    assert.equal(third.reason, 'live-project-capacity');
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 3').get().status, 'pending');
  } finally { void f.close(); }
});

test('parallel fake AGY runs have distinct files, branches, roots, and inherited indexes', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.repo, 'canonical-dirty.txt'), 'must stay canonical-only\n');
    addPrompt(f.db, 10, 'running'); // observational Codex row; AGY still owns two slots at max_parallel=3
    addPrompt(f.db, 11);
    addPrompt(f.db, 12);
    const r1 = reserveAntigravityRunClaim({ db: f.db, queueRowId: 11, sessionId: 's11', slug: 'orbit-test', canonicalRoot: f.repo, sandboxRoot: f.sandboxes });
    const r2 = reserveAntigravityRunClaim({ db: f.db, queueRowId: 12, sessionId: 's12', slug: 'orbit-test', canonicalRoot: f.repo, sandboxRoot: f.sandboxes });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.notEqual(r1.claim.parallel_slot, r2.claim.parallel_slot);
    assert.notEqual(r1.claim.worktree_path, r2.claim.worktree_path);
    assert.notEqual(r1.claim.execution_branch, r2.claim.execution_branch);

    provisionAntigravityWorktree({ canonicalRoot: f.repo, claim: r1.claim });
    provisionAntigravityWorktree({ canonicalRoot: f.repo, claim: r2.claim });
    assert.equal(existsSync(join(r1.claim.worktree_path, 'canonical-dirty.txt')), false);
    assert.equal(existsSync(join(r2.claim.worktree_path, 'canonical-dirty.txt')), false);
    assert.equal(existsSync(join(r1.claim.worktree_path, 'only-two.txt')), false);
    assert.equal(existsSync(join(r2.claim.worktree_path, 'only-one.txt')), false);

    const index1 = join(f.root, 'index-11');
    const index2 = join(f.root, 'index-12');
    initializeIsolatedIndex(r1.claim.worktree_path, index1);
    initializeIsolatedIndex(r2.claim.worktree_path, index2);
    runFakeAgent({ worktree: r1.claim.worktree_path, indexPath: index1, filename: 'only-one.txt', content: 'one\n', subject: '[Orbit] Prompt #11 — fake one' });
    runFakeAgent({ worktree: r2.claim.worktree_path, indexPath: index2, filename: 'only-two.txt', content: 'two\n', subject: '[Orbit] Prompt #12 — fake two' });

    const i1 = await integrateAntigravityRun({ db: f.db, canonicalRoot: f.repo, claim: r1.claim, promptNumber: 11, description: 'fake one', integrationRoot: f.sandboxes });
    const i2 = await integrateAntigravityRun({ db: f.db, canonicalRoot: f.repo, claim: r2.claim, promptNumber: 12, description: 'fake two', integrationRoot: f.sandboxes });
    assert.equal(i1.ok, true);
    assert.equal(i2.ok, true);
    assert.equal(git(f.repo, ['merge-base', '--is-ancestor', i1.runHead, i2.integrationBranch]), '');
    assert.equal(git(f.repo, ['merge-base', '--is-ancestor', i2.runHead, i2.integrationBranch]), '');
    assert.equal(readFileSync(join(f.repo, 'base.txt'), 'utf8'), 'base\n', 'canonical checkout files were not touched');
    assert.match(git(f.repo, ['show', `${i2.integrationBranch}:COMPLETION_LOG.archive.md`]), /Queue Row ID:\*\* q12/);

    await cleanupAntigravityWorktree({ db: f.db, canonicalRoot: f.repo, claim: r1.claim, terminalState: ANTIGRAVITY_CLAIM_STATES.COMPLETE });
    await cleanupAntigravityWorktree({ db: f.db, canonicalRoot: f.repo, claim: r2.claim, terminalState: ANTIGRAVITY_CLAIM_STATES.COMPLETE });
  } finally { await f.close(); }
});

test('same-base same-file integration reports conflict and never overwrites first run', async () => {
  const f = fixture();
  try {
    addPrompt(f.db, 21);
    addPrompt(f.db, 22);
    const a = reserveAntigravityRunClaim({ db: f.db, queueRowId: 21, sessionId: 's21', slug: 'orbit-test', canonicalRoot: f.repo, sandboxRoot: f.sandboxes }).claim;
    const b = reserveAntigravityRunClaim({ db: f.db, queueRowId: 22, sessionId: 's22', slug: 'orbit-test', canonicalRoot: f.repo, sandboxRoot: f.sandboxes }).claim;
    provisionAntigravityWorktree({ canonicalRoot: f.repo, claim: a });
    provisionAntigravityWorktree({ canonicalRoot: f.repo, claim: b });
    const indexA = join(f.root, 'index-21');
    const indexB = join(f.root, 'index-22');
    initializeIsolatedIndex(a.worktree_path, indexA);
    initializeIsolatedIndex(b.worktree_path, indexB);
    runFakeAgent({ worktree: a.worktree_path, indexPath: indexA, filename: 'shared.txt', content: 'first\n', subject: '[Orbit] Prompt #21 — first' });
    runFakeAgent({ worktree: b.worktree_path, indexPath: indexB, filename: 'shared.txt', content: 'second\n', subject: '[Orbit] Prompt #22 — second' });
    const first = await integrateAntigravityRun({ db: f.db, canonicalRoot: f.repo, claim: a, promptNumber: 21, integrationRoot: f.sandboxes });
    const second = await integrateAntigravityRun({ db: f.db, canonicalRoot: f.repo, claim: b, promptNumber: 22, integrationRoot: f.sandboxes });
    assert.equal(first.ok, true);
    assert.equal(second.ok, false);
    assert.equal(second.state, 'conflict');
    assert.equal(git(f.repo, ['show', `${first.integrationBranch}:shared.txt`]), 'first');
    assert.equal(f.db.prepare('SELECT state FROM runner_launch_claims WHERE queue_row_id = 22').get().state, 'conflict');
  } finally { await f.close(); }
});

test('restart reaper preserves a live-owned worktree and removes a stale terminal one', async () => {
  const f = fixture();
  try {
    addPrompt(f.db, 31, 'running');
    const claim = reserveAntigravityRunClaim({ db: f.db, queueRowId: 31, sessionId: 's31', slug: 'orbit-test', canonicalRoot: f.repo, sandboxRoot: f.sandboxes }).claim;
    provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    f.db.prepare("UPDATE runner_launch_claims SET updated_at = '2000-01-01T00:00:00.000Z'").run();
    const live = await reapAntigravityRunWorktrees({ db: f.db, projectRoots: { 'orbit-test': f.repo }, minAgeMs: 0, ownerIsLive: () => true });
    assert.deepEqual(live.skippedLive, [31]);
    assert.equal(existsSync(claim.worktree_path), true);
    f.db.prepare("UPDATE prompts SET status = 'failed' WHERE id = 31").run();
    const unknown = await reapAntigravityRunWorktrees({
      db: f.db,
      projectRoots: { 'orbit-test': f.repo },
      minAgeMs: 0,
      verifyOwner: async () => 'unknown',
    });
    assert.deepEqual(unknown.skippedLive, [31], 'an unavailable identity probe must preserve the worktree');
    assert.equal(existsSync(claim.worktree_path), true);
    const stale = await reapAntigravityRunWorktrees({ db: f.db, projectRoots: { 'orbit-test': f.repo }, minAgeMs: 0, ownerIsLive: () => false });
    assert.deepEqual(stale.reaped, [31]);
    assert.equal(existsSync(claim.worktree_path), false);
  } finally { await f.close(); }
});
