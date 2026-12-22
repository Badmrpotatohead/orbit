import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  prepareRunClaimContext,
  prepareRunClaimContextAsync,
  reassertPinnedDependencyBaseline,
  reassertPinnedDependencyBaselineAsync,
} from '../src/worktree-run-isolation.js';

const TEST_ROOT = resolve('.orbit/tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function commitOn(repo, branch, from, name, content) {
  git(repo, ['checkout', '-B', branch, from]);
  writeFileSync(join(repo, name), content);
  git(repo, ['add', '--', name]);
  git(repo, ['commit', '-m', `${branch}-${name}`]);
  return git(repo, ['rev-parse', 'HEAD']).toLowerCase();
}

function fixture() {
  const root = mkdtempSync(join(TEST_ROOT, 'dependency-baseline-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
  git(root, ['init', '--bare', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['config', 'branch.master.remote', 'origin']);
  git(repo, ['config', 'branch.master.merge', 'refs/heads/master']);
  git(repo, ['update-ref', 'refs/remotes/origin/master', base]);

  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      status TEXT,
      depends_on TEXT,
      content TEXT,
      launch_attempt_id TEXT,
      report_status TEXT,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      integration_method TEXT
    );
  `);
  const close = () => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, remote, db, base, close };
}

function addDependency(db, {
  id,
  number,
  runCommit,
  integratedCommit = null,
  method = 'commits_already_reachable',
  project = 'orbit',
  status = 'completed',
  reportStatus = 'shipped',
}) {
  db.prepare(`INSERT INTO prompts (
    id, project, prompt_number, status, launch_attempt_id, report_status,
    reported_commit_hash, commit_verified_hash, run_commit_hash,
    integrated_commit_hash, integration_method
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    project,
    String(number),
    status,
    `attempt-${id}`,
    reportStatus,
    runCommit,
    runCommit,
    runCommit,
    integratedCommit,
    method,
  );
}

function candidate(dependsOn, project = 'orbit') {
  return {
    id: 100,
    project,
    prompt_number: '100',
    depends_on: dependsOn,
    content: `[Orbit] Prompt #100 — dependent\ncomplexity: high\ndepends_on: ${dependsOn}`,
  };
}

function entry() {
  return { settings: { worktree: { isolation: 'required', dependencyMode: 'none', nativeRuntime: 'node', nativeModules: [] } } };
}

async function prepare(repo, db, row) {
  return prepareRunClaimContextAsync({ projectRoot: repo, projectEntry: entry(), db, candidateRow: row });
}

function prepareSync(repo, db, row) {
  return prepareRunClaimContext({ projectRoot: repo, projectEntry: entry(), db, candidateRow: row });
}

test('cross-project shipped dependencies are metadata-only for sync and async baseline preparation', async () => {
  const { repo, db, base, close } = fixture();
  try {
    const crossProjectCommit = 'a'.repeat(40);
    addDependency(db, { id: 1, number: 1, project: 'sivants-api', runCommit: crossProjectCommit });

    const contexts = [prepareSync(repo, db, candidate('sivants-api#1')), await prepare(repo, db, candidate('sivants-api#1'))];
    for (const context of contexts) {
      assert.equal(context.baselineCommit, base);
      assert.deepEqual(context.dependencyCommits.map(({ label, project, commit, baselinePinned }) => ({ label, project, commit, baselinePinned })), [{
        label: 'sivants-api#1', project: 'sivants-api', commit: crossProjectCommit, baselinePinned: false,
      }]);
    }
    reassertPinnedDependencyBaseline({
      projectRoot: repo,
      baselineCommit: contexts[0].baselineCommit,
      dependencyCommits: contexts[0].dependencyCommits,
    });
    await reassertPinnedDependencyBaselineAsync({
      projectRoot: repo,
      baselineCommit: contexts[1].baselineCommit,
      dependencyCommits: contexts[1].dependencyCommits,
    });
  } finally { close(); }
});

test('cross-project dependencies that have not shipped still block through the existing outcome error', async () => {
  const { repo, db, close } = fixture();
  try {
    addDependency(db, {
      id: 1,
      number: 1,
      project: 'sivants-api',
      runCommit: 'b'.repeat(40),
      status: 'waiting',
      reportStatus: null,
    });

    await assert.rejects(prepare(repo, db, candidate('sivants-api#1')), error => {
      assert.equal(error.code, 'DEPENDENCY_BASELINE_BLOCKED');
      assert.match(error.message, /sivants-api#1 outcome q1 is WAITING/i);
      return true;
    });
  } finally { close(); }
});

test('incident shape parks when the baseline and upstream candidate both miss the dependency content commit', async () => {
  const { repo, db, base, close } = fixture();
  try {
    const dependency = commitOn(repo, 'dependency', base, 'dependency.txt', 'dependency\n');
    const upstream = commitOn(repo, 'upstream-only', base, 'upstream.txt', 'unrelated upstream\n');
    git(repo, ['checkout', 'master']);
    git(repo, ['update-ref', 'refs/remotes/origin/master', upstream]);
    addDependency(db, { id: 1, number: 1, runCommit: dependency });

    await assert.rejects(prepare(repo, db, candidate('1')), error => {
      assert.equal(error.code, 'DEPENDENCY_BASELINE_BLOCKED');
      assert.match(error.message, /orbit#1 commit/);
      assert.match(error.message, new RegExp(dependency));
      // Launches start from origin (2026-09-12), so the named baseline is origin's tip.
      assert.match(error.message, new RegExp(`baseline=${upstream}`));
      assert.match(error.message, /not on refs\/remotes\/origin\/master yet/);
      return true;
    });
  } finally { close(); }
});

test('multi-dependency divergent histories never release against a baseline containing only one dependency', async () => {
  const { repo, db, base, close } = fixture();
  try {
    const first = commitOn(repo, 'master', base, 'first.txt', 'first\n');
    const second = commitOn(repo, 'second-dependency', base, 'second.txt', 'second\n');
    git(repo, ['checkout', 'master']);
    git(repo, ['update-ref', 'refs/remotes/origin/master', first]);
    addDependency(db, { id: 1, number: 1, runCommit: first });
    addDependency(db, { id: 2, number: 2, runCommit: second });

    await assert.rejects(prepare(repo, db, candidate('1, 2')), error => {
      assert.equal(error.code, 'DEPENDENCY_BASELINE_BLOCKED');
      assert.match(error.message, /orbit#2 commit/);
      assert.match(error.message, new RegExp(second));
      assert.doesNotMatch(error.message, /baseline blocked.*released/i);
      return true;
    });
  } finally { close(); }
});

test('clean fast-forward selects the immutable upstream commit without moving master or dirtying the checkout', async () => {
  const { repo, db, base, close } = fixture();
  try {
    const dependency = commitOn(repo, 'upstream-work', base, 'dependency.txt', 'dependency\n');
    git(repo, ['checkout', 'master']);
    git(repo, ['update-ref', 'refs/remotes/origin/master', dependency]);
    addDependency(db, { id: 1, number: 1, runCommit: dependency });
    const headBefore = git(repo, ['rev-parse', 'refs/heads/master']);
    const statusBefore = git(repo, ['status', '--porcelain=v1']);

    const context = await prepare(repo, db, candidate('1'));
    assert.equal(context.baselineCommit, dependency);
    assert.equal(context.upstreamRef, 'refs/remotes/origin/master');
    await reassertPinnedDependencyBaselineAsync({
      projectRoot: repo,
      baselineCommit: context.baselineCommit,
      dependencyCommits: context.dependencyCommits,
    });

    assert.equal(git(repo, ['rev-parse', 'refs/heads/master']), headBefore);
    assert.equal(git(repo, ['status', '--porcelain=v1']), statusBefore);
  } finally { close(); }
});

test('commits_already_reachable validates the content commit rather than a different integrated_commit_hash', async () => {
  const { repo, db, base, close } = fixture();
  try {
    const contentCommit = commitOn(repo, 'master', base, 'content.txt', 'content\n');
    const integrationPoint = commitOn(repo, 'integration-point', base, 'integration.txt', 'integration point\n');
    git(repo, ['checkout', 'master']);
    // A shipped dependency is on origin; launches start from origin (2026-09-12).
    git(repo, ['update-ref', 'refs/remotes/origin/master', contentCommit]);
    addDependency(db, { id: 1, number: 1, runCommit: contentCommit, integratedCommit: integrationPoint });

    const context = await prepare(repo, db, candidate('1'));
    assert.equal(context.baselineCommit, contentCommit);
    assert.equal(context.dependencyCommits[0].commit, contentCommit);
    assert.equal(context.dependencyCommits[0].source, 'run_commit_hash');
    assert.notEqual(context.dependencyCommits[0].commit, integrationPoint);
  } finally { close(); }
});

// Chris, 2026-09-12: every launch starts from origin. A diverged local checkout
// used to park the dependent here (#6948); on 2026-09-12 that parked #7413, #7416
// and #7418 for 2.5 hours behind dependencies already on origin.
test('non-fast-forward divergence launches from origin and leaves the operator checkout byte-for-byte untouched', async () => {
  const { repo, db, base, close } = fixture();
  try {
    commitOn(repo, 'master', base, 'local.txt', 'local\n');
    const dependency = commitOn(repo, 'upstream-diverged', base, 'dependency.txt', 'dependency\n');
    git(repo, ['checkout', 'master']);
    git(repo, ['update-ref', 'refs/remotes/origin/master', dependency]);
    addDependency(db, { id: 1, number: 1, runCommit: dependency });
    const headBefore = git(repo, ['rev-parse', 'refs/heads/master']);
    const statusBefore = git(repo, ['status', '--porcelain=v1']);

    const context = await prepare(repo, db, candidate('1'));
    assert.equal(context.baselineCommit, dependency);
    assert.equal(context.upstreamRef, 'refs/remotes/origin/master');
    assert.equal(git(repo, ['rev-parse', 'refs/heads/master']), headBefore);
    assert.equal(git(repo, ['status', '--porcelain=v1']), statusBefore);
  } finally { close(); }
});
