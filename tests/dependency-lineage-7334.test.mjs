import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  prepareRunClaimContextAsync,
  prepareRunClaimContext,
  makeIsolationClaimHook,
  provisionRunWorktreeAsync,
  reassertDependencyOutcomeIdentity,
  resolveDependencyContentCommits,
  reassertPinnedDependencyBaselineAsync,
} from '../src/worktree-run-isolation.js';

import { getDependencyOutcomeRows } from '../src/prompt-outcome-row.js';
import { resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';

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
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
  git(root, ['init', '--bare', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  // These tests exercise prompt lineage, not remote publication, and commit their
  // dependencies straight to local master. master tracks no upstream here, so the
  // launch baseline is the local canonical tip. Launching from origin when the
  // canonical branch tracks one is covered by launch-baseline-from-origin.test.mjs.
  git(repo, ['update-ref', 'refs/remotes/origin/master', base]);

  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      status TEXT,
      verdict TEXT,
      depends_on TEXT,
      content TEXT,
      launch_attempt_id TEXT,
      report_status TEXT,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      integration_method TEXT, metadata TEXT, replaced_by_queue_id INTEGER,
      fallback_from INTEGER, parent_queue_row_id INTEGER, retry_of_queue_id INTEGER,
      terminal_reason TEXT, launch_state TEXT
    );
  `);
  db.exec('CREATE TABLE prompts_archive AS SELECT * FROM prompts WHERE 0');
  const close = () => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, remote, db, base, close };
}

function addDependency(db, { id, number, runCommit, integratedCommit = null, method = 'commits_already_reachable' }) {
  db.prepare(`INSERT INTO prompts (
    id, project, prompt_number, status, launch_attempt_id, report_status,
    reported_commit_hash, commit_verified_hash, run_commit_hash,
    integrated_commit_hash, integration_method
  ) VALUES (?, 'orbit', ?, 'completed', ?, 'shipped', ?, ?, ?, ?, ?)`).run(
    id,
    String(number),
    `attempt-${id}`,
    runCommit,
    runCommit,
    runCommit,
    integratedCommit,
    method,
  );
}

function candidate(dependsOn) {
  return {
    id: 100,
    project: 'orbit',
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


function fallback(db, commit, { legacy = true, fromOnly = false } = {}) {
  db.prepare(`INSERT INTO prompts (id, project, prompt_number, status, metadata, replaced_by_queue_id)
    VALUES (948, 'orbit', '119', 'superseded', ?, ?)`).run(
    JSON.stringify(legacy && !fromOnly ? { fallback_to: 964 } : {}), legacy ? null : 964);
  db.prepare(`INSERT INTO prompts (id, project, prompt_number, status, metadata, fallback_from,
    launch_attempt_id, commit_verified_hash) VALUES (964, 'orbit', NULL, 'completed', ?, ?, 'fallback-attempt', ?)`).run(
    JSON.stringify(fromOnly ? { fallback_from: 948 } : {}), fromOnly ? null : 948, commit);
}

function readiness(db, number = '119') {
  return resolveDependencySatisfaction({ db, project: 'orbit', dependency: number });
}

for (const partition of ['live', 'predecessor', 'successor', 'both']) {
  test(`q948/q964 legacy null-number fallback provisions its changes with ${partition} archived`, async () => {
    const f = fixture();
    try {
      const implementation = commitOn(f.repo, 'master', f.base, 'fallback.txt', 'fallback implementation\n');
      const followup = commitOn(f.repo, 'master', implementation, 'coverage.txt', 'coverage follow-up\n');
      fallback(f.db, followup);
      f.db.exec(`CREATE TABLE prompt_completion_evidence (queue_row_id INTEGER, launch_attempt_id TEXT, status TEXT, commit_hash TEXT)`);
      f.db.prepare("INSERT INTO prompt_completion_evidence VALUES (964, 'fallback-attempt', 'completed', ?)").run(implementation);
      for (const id of partition === 'both' ? [948, 964] : partition === 'predecessor' ? [948] : partition === 'successor' ? [964] : []) {
        f.db.prepare('INSERT INTO prompts_archive SELECT * FROM prompts WHERE id = ?').run(id);
        f.db.prepare('DELETE FROM prompts WHERE id = ?').run(id);
      }
      addDependency(f.db, { id: 2, number: 2, runCommit: f.base });
      const row = candidate('119, 2');
      f.db.prepare("INSERT INTO prompts (id, project, prompt_number, status, depends_on, metadata) VALUES (100, 'orbit', '100', 'running', '119, 2', '{}')").run();
      const ready = readiness(f.db);
      assert.equal(ready.satisfied, true);
      assert.equal(ready.queueRowId, 964);
      const context = await prepare(f.repo, f.db, row);
      assert.equal(context.dependencyCommits[0].queueRowId, ready.queueRowId);
      assert.equal(context.dependencyCommits[0].commit, followup);
      assert.equal(context.dependencyCommits[1].queueRowId, 2);
      const syncContext = prepareRunClaimContext({ db: f.db, projectRoot: f.repo, projectEntry: entry(), candidateRow: row });
      assert.equal(syncContext.dependencyCommits[0].commit, followup);
      const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo, ...context });
      const ownership = hook(f.db, 100);
      await provisionRunWorktreeAsync({ db: f.db, projectRoot: f.repo, ownership, worktreeConfig: context.worktreeConfig });
      assert.equal(readFileSync(join(ownership.worktreePath, 'fallback.txt'), 'utf8'), 'fallback implementation\n');
      assert.equal(readFileSync(join(ownership.worktreePath, 'coverage.txt'), 'utf8'), 'coverage follow-up\n');
      const predecessor = getDependencyOutcomeRows(f.db, 'orbit', '119')[0];
      assert.equal(predecessor.commit_verified_hash, null);
      assert.equal(predecessor.replaced_by_queue_id, null);
    } finally { f.close(); }
  });
}

test('reverse legacy metadata and durable links resolve manual suffix and multi-hop attempts, not newest rows', async () => {
  const f = fixture();
  try {
    fallback(f.db, f.base, { fromOnly: true });
    f.db.exec(`UPDATE prompts SET metadata = '{"fallback_from":"948"}' WHERE id = 964`);
    assert.equal(readiness(f.db).queueRowId, 964);
    f.db.prepare("UPDATE prompts SET replaced_by_queue_id = 970, status = 'superseded' WHERE id = 964").run();
    f.db.prepare("INSERT INTO prompts (id, project, prompt_number, status, parent_queue_row_id, replaced_by_queue_id) VALUES (970, 'orbit', '119a', 'superseded', 964, 980)").run();
    f.db.prepare("INSERT INTO prompts (id, project, prompt_number, status, parent_queue_row_id, commit_verified_hash) VALUES (980, 'orbit', '119b', 'completed', 970, ?)").run(f.base);
    addDependency(f.db, { id: 999, number: '119c', runCommit: 'a'.repeat(40) });
    for (const number of ['119', '119a', '119b']) {
      const ready = readiness(f.db, number);
      const context = await prepare(f.repo, f.db, candidate(number));
      assert.equal(ready.satisfied, true);
      assert.equal(ready.queueRowId, 980);
      assert.equal(context.dependencyCommits[0].queueRowId, ready.queueRowId);
    }
  } finally { f.close(); }
});

test('missing, cyclic, cross-project, conflicting links, and unfinished successors block readiness and baselines together', async () => {
  const f = fixture();
  try {
    fallback(f.db, f.base);
    const cases = [
      "UPDATE prompts SET metadata = '{\"fallback_to\":999}' WHERE id = 948; UPDATE prompts SET fallback_from = NULL WHERE id = 964",
      "UPDATE prompts SET replaced_by_queue_id = 948 WHERE id = 964",
      "UPDATE prompts SET project = 'another-project' WHERE id = 964",
      "UPDATE prompts SET replaced_by_queue_id = 999 WHERE id = 948",
      "UPDATE prompts SET parent_queue_row_id = 1000 WHERE id = 964",
      ...['partial', 'running', 'cancelled', 'pending', 'finalizing'].map(status => `UPDATE prompts SET status = '${status}' WHERE id = 964`),
      "UPDATE prompts SET terminal_reason = '{\"state\":\"PARTIAL\"}' WHERE id = 964",
      "UPDATE prompts SET status = 'running', terminal_reason = '{\"state\":\"SHIPPED\"}' WHERE id = 964",
      "INSERT INTO prompts (id, project, prompt_number, status, commit_verified_hash) VALUES (999, 'orbit', '119', 'completed', 'aaaaaaaa')",
      "INSERT INTO prompts_archive SELECT * FROM prompts WHERE id = 964; UPDATE prompts_archive SET commit_verified_hash = 'bbbbbbbb' WHERE id = 964",
    ];
    for (const mutation of cases) {
      f.db.exec('SAVEPOINT scenario');
      f.db.exec(mutation);
      const ready = readiness(f.db);
      assert.equal(ready.satisfied, false, mutation);
      await assert.rejects(prepare(f.repo, f.db, candidate('119')), /Dependency baseline blocked/, mutation);
      f.db.exec('ROLLBACK TO scenario; RELEASE scenario');
    }
    assert.equal(readiness(f.db).satisfied, true);
  } finally { f.close(); }
});

test('contradictory authoritative commits block, but foreign project and stale attempt evidence do not contaminate the outcome', async () => {
  const f = fixture();
  try {
    const implementation = commitOn(f.repo, 'master', f.base, 'implementation.txt', 'implementation');
    const unrelated = commitOn(f.repo, 'unrelated', f.base, 'unrelated.txt', 'unrelated');
    git(f.repo, ['checkout', 'master']);
    fallback(f.db, implementation);
    f.db.exec(`CREATE TABLE prompt_completion_evidence (queue_row_id INTEGER, project TEXT, launch_attempt_id TEXT, status TEXT, commit_hash TEXT)`);
    f.db.prepare("INSERT INTO prompt_completion_evidence VALUES (964, 'orbit', 'fallback-attempt', 'completed', ?)").run(unrelated);
    await assert.rejects(prepare(f.repo, f.db, candidate('119')), /conflicting authoritative completion commits/);
    f.db.exec("UPDATE prompt_completion_evidence SET launch_attempt_id = 'stale-attempt'");
    assert.equal((await prepare(f.repo, f.db, candidate('119'))).dependencyCommits[0].commit, implementation);
    f.db.exec("UPDATE prompt_completion_evidence SET launch_attempt_id = 'fallback-attempt', project = 'foreign'");
    assert.equal((await prepare(f.repo, f.db, candidate('119'))).dependencyCommits[0].commit, implementation);
  } finally { f.close(); }
});

test('cherry-pick successor requires and selects its canonical mapping', async () => {
  const f = fixture();
  try {
    const source = commitOn(f.repo, 'source', f.base, 'change.txt', 'change');
    commitOn(f.repo, 'master', f.base, 'canonical.txt', 'canonical');
    git(f.repo, ['cherry-pick', source]);
    const mapped = git(f.repo, ['rev-parse', 'HEAD']);
    assert.notEqual(source, mapped);
    fallback(f.db, source, { legacy: false });
    f.db.prepare("UPDATE prompts SET run_commit_hash = ?, integrated_commit_hash = ?, integration_method = 'cherry_pick' WHERE id = 964").run(source, mapped);
    const context = await prepare(f.repo, f.db, candidate('119'));
    assert.equal(context.dependencyCommits[0].commit, mapped);
    assert.equal(context.dependencyCommits[0].queueRowId, readiness(f.db).queueRowId);
    f.db.exec('UPDATE prompts SET run_commit_hash = NULL WHERE id = 964');
    assert.equal((await prepare(f.repo, f.db, candidate('119'))).dependencyCommits[0].commit, mapped);
    const contradictory = commitOn(f.repo, 'contradictory', f.base, 'contradictory.txt', 'contradictory');
    git(f.repo, ['checkout', 'master']);
    f.db.exec('CREATE TABLE prompt_completion_evidence (queue_row_id INTEGER, launch_attempt_id TEXT, status TEXT, commit_hash TEXT)');
    f.db.prepare("INSERT INTO prompt_completion_evidence VALUES (964, 'fallback-attempt', 'completed', ?)").run(contradictory);
    await assert.rejects(prepare(f.repo, f.db, candidate('119')), /conflicting cherry-pick completion commits/);
    f.db.exec('DROP TABLE prompt_completion_evidence');
    f.db.exec('UPDATE prompts SET integrated_commit_hash = NULL WHERE id = 964');
    assert.throws(() => resolveDependencyContentCommits({ db: f.db, candidateRow: candidate('119') }), /no integrated commit mapping/);
  } finally { f.close(); }
});

test('two-dependency pre-claim and claim-hook reassertions name every real identity field that changed', async () => {
  const f = fixture();
  try {
    fallback(f.db, f.base);
    addDependency(f.db, { id: 2, number: 2, runCommit: f.base });
    f.db.prepare("INSERT INTO prompts (id, project, prompt_number, status, depends_on, metadata) VALUES (100, 'orbit', '100', 'running', '119, 2', '{}')").run();
    const context = await prepare(f.repo, f.db, candidate('119, 2'));
    const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo, ...context });
    for (const scenario of [
      { mutation: "UPDATE prompts SET launch_attempt_id = 'different-attempt' WHERE id = 964", label: 'orbit#119', field: 'launchAttemptId' },
      { mutation: "UPDATE prompts SET commit_verified_hash = 'bbbbbbbb' WHERE id = 2", label: 'orbit#2', field: 'commitVerifiedHash' },
      { mutation: "UPDATE prompts SET verdict = 'shipped' WHERE id = 964", label: 'orbit#119', field: 'verdict' },
      { mutation: `UPDATE prompts SET terminal_reason = '{"state":"SHIPPED","evidence":{"writer":"refresh"}}' WHERE id = 2`, label: 'orbit#2', field: 'terminalReasonState' },
      {
        mutation: `UPDATE prompts SET status = 'superseded', replaced_by_queue_id = 965 WHERE id = 964;
          INSERT INTO prompts (id, project, status, launch_attempt_id, commit_verified_hash, retry_of_queue_id, parent_queue_row_id)
          VALUES (965, 'orbit', 'completed', 'retry-attempt', '${f.base}', 964, 964)`,
        label: 'orbit#119',
        field: 'queueRowId',
      },
      { mutation: "UPDATE prompts SET depends_on = '119' WHERE id = 100", label: 'orbit#2', field: 'dependencyLabel' },
    ]) {
      f.db.exec('SAVEPOINT race');
      f.db.exec(scenario.mutation);
      assert.throws(() => hook(f.db, 100), error => {
        assert.equal(error.code, 'DEPENDENCY_BASELINE_BLOCKED');
        assert.match(error.message, new RegExp(scenario.label.replace('#', '\\#')));
        assert.match(error.message, new RegExp(scenario.field));
        assert.ok(error.dependencies.some(item => item.label === scenario.label
          && item.changedFields.includes(scenario.field)));
        assert.ok(error.dependencies.every(item => !('commit' in item)
          && !('identity' in item) && !('evidenceIdentity' in item)));
        return true;
      });
      f.db.exec('ROLLBACK TO race; RELEASE race');
    }
    assert.equal(reassertDependencyOutcomeIdentity(f.db, context.dependencyCommits, candidate('119, 2')), true);
    let changed = false;
    await assert.rejects(prepareRunClaimContextAsync({ projectRoot: f.repo, projectEntry: entry(), db: f.db, candidateRow: candidate('119, 2'),
      runGit: async (cwd, args) => {
        if (!changed) { changed = true; f.db.exec("UPDATE prompts SET launch_attempt_id = 'raced' WHERE id = 2"); }
        const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
        return { ...result, ok: result.status === 0, stdout: result.stdout.trim() };
      },
    }), error => {
      assert.match(error.message, /orbit#2 \(launchAttemptId\)/);
      return true;
    });
    const withoutDependencies = await prepare(f.repo, f.db, candidate(''));
    assert.throws(() => makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo, ...withoutDependencies })(f.db, 100),
      /orbit#119.*dependencyLabel/, 'a newly added dependency must invalidate an empty preflight snapshot');
  } finally { f.close(); }
});

test('stored JSON dependency arrays retain the original numbered requirement', () => {
  const f = fixture();
  try {
    fallback(f.db, f.base);
    assert.equal(resolveDependencyContentCommits({ db: f.db, candidateRow: candidate('["#119"]') })[0].queueRowId, 964);
    assert.throws(() => resolveDependencyContentCommits({ db: f.db, candidateRow: candidate('[invalid]') }), /malformed dependency/);
  } finally { f.close(); }
});

test('reverse links identify the predecessor independently of row order or queue ID ordering', () => {
  const rows = [
    { id: 20, project: 'orbit', fallback_from: 90, status: 'partial', commit_verified_hash: 'aaaaaaaa' },
    { id: 90, project: 'orbit', status: 'superseded' },
  ];
  const result = resolveDependencySatisfaction({ dependency: '119', queueRows: rows,
    projectionEntry: { status: 'shipped', finalState: 'SHIPPED', commit: 'bbbbbbbb' }, logShipped: true });
  assert.equal(result.satisfied, false, 'the predecessor projection cannot satisfy a partial successor');
  assert.equal(result.reason, 'queue-successor-partial');
});
