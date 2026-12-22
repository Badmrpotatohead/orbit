import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runGitInWorker } from '../src/git-executor.js';

function cleanGitEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)));
}
const fixtureRunGit = (cwd, args, options) => runGitInWorker(cwd, args, { ...options, env: cleanGitEnv(options.env) });

import { computeFinalVerdict } from '../src/queue-finalization.js';
import { runPostPublishAssertions } from '../src/post-publish-assertions.js';
import {
  getRecordedRunCommits, provisionRunCommitRecorder, recordRunCommitAtCommitTime,
} from '../src/run-commit-record.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

function git(cwd, args, env = cleanGitEnv()) {
  return String(execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }) || '').trim();
}

function write(path, value) {
  writeFileSync(path, value, 'utf8');
}

function fixture() {
  const scratch = resolve('.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'orbit-6108-'));
  const repo = join(root, 'repo');
  const records = join(root, 'records');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'run/q782']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  const originalHooks = join(repo, '.fixture-hooks');
  mkdirSync(originalHooks, { recursive: true });
  const originalHook = join(originalHooks, 'post-commit');
  write(originalHook, `#!/bin/sh\nprintf 'original\\n' >> ${JSON.stringify(join(root, 'original-hook.log'))}\n`);
  // RULING (#6108): the chained post-commit hook is the attribution contract;
  // executable-bit setup is only a POSIX fixture concern. Windows Git invokes
  // this hook through sh, while native Windows has no `chmod` executable.
  if (process.platform !== 'win32') execFileSync('chmod', ['+x', originalHook]);
  git(repo, ['config', 'core.hooksPath', originalHooks]);
  write(join(repo, 'seed.txt'), 'seed\n');
  git(repo, ['add', 'seed.txt']);
  git(repo, ['commit', '-m', 'fixture baseline']);
  const baseline = git(repo, ['rev-parse', 'HEAD']);

  const dbPath = join(root, 'queue.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, launch_attempt_id TEXT,
      root_queue_row_id INTEGER, authoritative_prompt_number TEXT,
      prompt_number TEXT, initial_head TEXT, metadata TEXT,
      commit_verified_at TEXT, commit_verified_hash TEXT, updated_at TEXT
    );
    CREATE TABLE prompt_run_commits (
      id INTEGER PRIMARY KEY AUTOINCREMENT, queue_row_id INTEGER NOT NULL,
      project TEXT NOT NULL, commit_hash TEXT NOT NULL, commit_sequence INTEGER NOT NULL,
      run_branch TEXT, baseline_commit TEXT NOT NULL, run_token TEXT NOT NULL,
      launch_attempt_id TEXT, record_source TEXT, receipt_path TEXT, recorded_at TEXT,
      UNIQUE(project, commit_hash), UNIQUE(queue_row_id, run_token, commit_sequence)
    );
    CREATE TABLE prompt_commit_ownership (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, commit_hash TEXT NOT NULL,
      queue_row_id INTEGER NOT NULL, root_queue_row_id INTEGER NOT NULL,
      authoritative_prompt_number TEXT, ownership_source TEXT NOT NULL,
      is_task_commit INTEGER NOT NULL, evidence_json TEXT, project_root TEXT,
      prompt_number TEXT, source_node TEXT, canonical_ref TEXT, baseline_commit TEXT,
      verification_source TEXT, verified_at TEXT, run_identity_json TEXT,
      UNIQUE(project, commit_hash)
    );
  `);
  db.prepare('INSERT INTO prompts (id, project, launch_attempt_id, root_queue_row_id, authoritative_prompt_number, prompt_number, initial_head, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(782, 'fixture', 'attempt-782', 782, '6108', '6108', baseline, JSON.stringify({
      canonicalRunIdentity: { queueRowId: 782, canonicalRef: 'refs/heads/run/q782', baselineCommit: baseline, sourceNode: 'test-node' },
    }));
  return { root, repo, records, baseline, db, dbPath };
}

test('commit-time hook records every run commit and excludes a concurrent unrelated commit', async (t) => {
  const f = fixture();
  t.after(() => { f.db.close(); rmSync(f.root, { recursive: true, force: true }); });
  const recorder = await provisionRunCommitRecorder({
    runGit: fixtureRunGit,
    queueRowId: 782,
    project: 'fixture',
    worktreePath: f.repo,
    baselineCommit: f.baseline,
    runToken: 'run-token-782',
    launchAttemptId: 'attempt-782',
    runBranch: 'run/q782',
    queueDbPath: f.dbPath,
    recordsRoot: f.records,
  });
  f.db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({
    canonicalRunIdentity: { queueRowId: 782, canonicalRef: 'refs/heads/run/q782', baselineCommit: f.baseline, sourceNode: 'test-node' },
    commitAttributionRecord: recorder.metadata,
  }), 782);
  const runEnv = { ...cleanGitEnv(), ...recorder.env };

  write(join(f.repo, 'one.txt'), 'one\n');
  git(f.repo, ['add', 'one.txt'], runEnv);
  git(f.repo, ['commit', '-m', '[Fixture] Prompt #6108 — first run commit'], runEnv);
  const first = git(f.repo, ['rev-parse', 'HEAD']);

  write(join(f.repo, 'unrelated.txt'), 'unrelated\n');
  git(f.repo, ['add', 'unrelated.txt']);
  git(f.repo, ['commit', '-m', '[Fixture] unrelated concurrent commit']);
  const unrelated = git(f.repo, ['rev-parse', 'HEAD']);

  write(join(f.repo, 'two.txt'), 'two\n');
  git(f.repo, ['add', 'two.txt'], runEnv);
  git(f.repo, ['commit', '-m', '[Fixture] Prompt #6108 — second run commit', '-m', 'Orbit-Run-Id: attempt-782'], runEnv);
  const second = git(f.repo, ['rev-parse', 'HEAD']);

  for (const hash of [first, second]) {
    assert.equal(git(f.repo, ['show', '-s', '--format=%(trailers:key=Orbit-Run-Id,valueonly)', hash]), 'attempt-782');
  }
  assert.equal(git(f.repo, ['show', '-s', '--format=%(trailers:key=Orbit-Run-Id,valueonly)', unrelated]), '');

  const recorded = getRecordedRunCommits(f.db, 782, { recordsRoot: f.records });
  assert.deepEqual(recorded.map(item => item.hash), [first, second]);
  assert.equal(recorded.some(item => item.hash === unrelated), false);
  assert.deepEqual(recorded.map(item => item.sequence), [1, 2]);
  assert.ok(recorded.every(item => item.branch === 'run/q782'));
  assert.ok(recorded.every(item => item.baselineCommit === f.baseline));
  assert.ok(recorded.every(item => item.runToken === 'run-token-782'));
  assert.ok(recorded.every(item => item.launchAttemptId === 'attempt-782'));
  assert.equal(readFileSync(join(f.root, 'original-hook.log'), 'utf8').trim().split(/\r?\n/).length, 4, 'the existing post-commit hook remains chained');

  const verdict = await computeFinalVerdict({
    result: { exitCode: 0, commits: [{ hash: unrelated, message: '[Fixture] Prompt #6108 — misleading recent commit' }] },
    prompt: { number: 6108, projectPath: f.repo, startedAt: new Date(Date.now() - 60_000).toISOString() },
    recordedRunCommits: recorded,
    attributionRecordExpected: true,
    isCommitReachable: () => true,
  });
  assert.equal(verdict.attributedCommit, second);
  assert.equal(verdict.primaryCommit, second);
  assert.equal(verdict.attributionSource, 'recorded');
  assert.deepEqual(verdict.secondaryCommits, [first]);
  assert.equal(verdict.recordedCommits.some(item => item.hash === unrelated), false);

  const assertions = await runPostPublishAssertions({
    projectRoot: f.repo,
    canonicalRef: 'refs/heads/run/q782',
    runBranch: 'run/q782',
    runCommits: recorded.map(item => item.hash),
    attributionSource: 'recorded',
    baselineCommit: f.baseline,
  });
  assert.equal(assertions.attributionSource, 'recorded');
  assert.deepEqual(assertions.runCommits, [first, second]);
  assert.equal(assertions.runCommits.includes(unrelated), false);
  assert.equal(assertions.checks.find(check => check.name === 'reachability')?.passed, true);
});

test('q12592: a commit in another repository under the run environment never records the run baseline', async (t) => {
  const f = fixture();
  t.after(() => { f.db.close(); rmSync(f.root, { recursive: true, force: true }); });
  const recorder = await provisionRunCommitRecorder({
    runGit: fixtureRunGit,
    queueRowId: 782, project: 'fixture', worktreePath: f.repo, baselineCommit: f.baseline,
    runToken: 'run-token-782', launchAttemptId: 'attempt-782', runBranch: 'run/q782',
    queueDbPath: f.dbPath, recordsRoot: f.records,
  });
  f.db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({ commitAttributionRecord: recorder.metadata }), 782);
  const runEnv = { ...cleanGitEnv(), ...recorder.env };
  // q12592's agent ran a test that committed in a scratch repository with the
  // run's hook environment while run/q12592 still sat on its launch head.
  const scratch = join(f.root, 'scratch');
  mkdirSync(scratch, { recursive: true });
  git(scratch, ['init', '-b', 'master'], runEnv);
  git(scratch, ['config', 'user.email', 'orbit-test@example.invalid'], runEnv);
  git(scratch, ['config', 'user.name', 'Orbit Test'], runEnv);
  write(join(scratch, 'fixture.txt'), 'fixture\n');
  git(scratch, ['add', 'fixture.txt'], runEnv);
  git(scratch, ['commit', '-m', 'scratch fixture'], runEnv);
  assert.deepEqual(getRecordedRunCommits(f.db, 782, { recordsRoot: f.records }), []);
  assert.equal(f.db.prepare('SELECT commit_verified_hash FROM prompts WHERE id = 782').get().commit_verified_hash, null);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM prompt_commit_ownership').get().n, 0, 'the launch commit is never owned by the run');

  write(join(f.repo, 'one.txt'), 'one\n');
  git(f.repo, ['add', 'one.txt'], runEnv);
  git(f.repo, ['commit', '-m', '[Fixture] Prompt #6108 — run commit'], runEnv);
  const runCommit = git(f.repo, ['rev-parse', 'HEAD']);
  assert.deepEqual(getRecordedRunCommits(f.db, 782, { recordsRoot: f.records }).map(item => item.hash), [runCommit]);
});

test('runner-created commits use the same durable current-attempt record', async (t) => {
  const f = fixture();
  t.after(() => { f.db.close(); rmSync(f.root, { recursive: true, force: true }); });
  const recorder = await provisionRunCommitRecorder({
    runGit: fixtureRunGit,
    queueRowId: 782,
    project: 'fixture',
    worktreePath: f.repo,
    baselineCommit: f.baseline,
    runToken: 'runner-token-782',
    launchAttemptId: 'attempt-782',
    runBranch: null,
    queueDbPath: f.dbPath,
    recordsRoot: f.records,
  });
  f.db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({
    commitAttributionRecord: recorder.metadata,
  }), 782);
  write(join(f.repo, 'runner.txt'), 'runner\n');
  git(f.repo, ['add', 'runner.txt']);
  git(f.repo, ['commit', '-m', '[Fixture] Prompt #6108 — runner commit']);
  const hash = git(f.repo, ['rev-parse', 'HEAD']);
  const receipt = await recordRunCommitAtCommitTime({
    runGit: fixtureRunGit,
    db: f.db,
    queueRowId: 782,
    commitHash: hash,
    worktreePath: f.repo,
    recordsRoot: f.records,
  });
  const recorded = getRecordedRunCommits(f.db, 782, { recordsRoot: f.records });
  assert.equal(receipt.branch, 'run/q782', 'missing branch metadata is discovered through the async executor');
  assert.deepEqual(recorded.map(item => item.hash), [hash]);
  assert.equal(recorded[0].runToken, 'runner-token-782');
  assert.equal(recorded[0].recordSource, 'runner-commit');
});

test('legacy inference remains labelled and a missing record on a new row is visible as a bug', async () => {
  const commit = 'a'.repeat(40);
  const base = {
    result: { exitCode: 0, commits: [{ hash: commit, message: '[Fixture] Prompt #6108 — legacy', committedAt: new Date().toISOString(), touchedFiles: ['src/a.js'] }] },
    prompt: { number: 6108, startedAt: new Date(Date.now() - 1000).toISOString() },
    isCommitReachable: () => true,
  };
  const legacy = await computeFinalVerdict(base);
  assert.equal(legacy.attributionSource, undefined, 'legacy source is attached by settlement without changing the legacy pure return shape');
  const brokenNew = await computeFinalVerdict({ ...base, attributionRecordExpected: true });
  assert.equal(brokenNew.attributionSource, 'inferred-new-row-bug');
  assert.ok(brokenNew.reasons.includes('new-row-attribution-record-missing'));
  const commitlessNew = await computeFinalVerdict({
    result: { exitCode: 0, commits: [], expectsCommit: false },
    prompt: { number: 6108, expectsCommit: false },
    attributionRecordExpected: true,
  });
  assert.equal(commitlessNew.attributionSource, 'recorded');
  assert.equal(commitlessNew.reasons.includes('new-row-attribution-record-missing'), false);
});

test('a canonical cherry-pick twin ships a recorded run commit and records its integrated hash', async () => {
  const runCommit = 'a'.repeat(40);
  const canonicalTwin = 'b'.repeat(40);
  const verdict = await computeFinalVerdict({
    result: { exitCode: 0, expectsCommit: true },
    prompt: { number: 6312, startedAt: new Date(Date.now() - 60_000).toISOString() },
    recordedRunCommits: [{ hash: runCommit }],
    attributionRecordExpected: true,
    isCommitReachable: () => false,
    findPatchEquivalent: hash => hash === runCommit ? canonicalTwin : null,
  });
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.attributedCommit, runCommit);
  assert.equal(verdict.integratedAs, canonicalTwin);
  assert.ok(verdict.reasons.includes('attributed-patch-equivalent-on-canonical'));
});

test('an absent run patch stays partial and preserves actionable publication gate evidence', async () => {
  const absent = 'b'.repeat(40);
  const verdict = await computeFinalVerdict({
    result: {
      exitCode: 0,
      expectsCommit: true,
      autoPushRecovery: { status: 'alarm', category: 'safety-gate-failed', gateName: 'attributed-commit-reachable', firstErrorLine: 'fatal: commit is not an ancestor' },
    },
    prompt: { number: 6312 },
    recordedRunCommits: [{ hash: absent }],
    attributionRecordExpected: true,
    isCommitReachable: () => false,
    findPatchEquivalent: () => null,
  });
  assert.equal(verdict.status, 'partial');
  assert.equal(verdict.attributedCommit, 'none');
  assert.ok(verdict.reasons.includes('publication-gate:attributed-commit-reachable:fatal: commit is not an ancestor'));
});

test('desktop and PWA completion rows expose recorded, legacy, and missing-record sources', () => {
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  const mobilePipeline = readFileSync(resolve('orbit-mobile/src/components/Pipeline.tsx'), 'utf8');
  assert.ok(dashboard.includes('Attribution: recorded'));
  assert.ok(dashboard.includes('Attribution: inferred (legacy)'));
  assert.ok(dashboard.includes('Attribution: inferred — missing record'));
  assert.ok(mobilePipeline.includes("attributionSource === 'recorded' ? 'recorded'"));
  assert.ok(mobilePipeline.includes("attributionSource === 'inferred' ? 'inferred (legacy)'"));
  assert.ok(mobilePipeline.includes("'inferred — missing record'"));
  assert.ok(dashboard.includes('data-orbit-attribution-source'));
  assert.ok(mobilePipeline.includes('data-orbit-attribution-source'));
});
