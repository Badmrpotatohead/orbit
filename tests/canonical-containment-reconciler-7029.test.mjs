import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { reconcileCanonicalContainment } from '../src/canonical-containment-reconciler.js';
import { DatabaseSync } from './helpers/sqlite.mjs';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key)) delete env[key];
  }
  return env;
}

function fixtureRepo() {
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'canonical-containment-7029-'));
  const git = args => execFileSync('git', args, {
    cwd: root,
    env: cleanGitEnv(),
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  git(['init', '--initial-branch=master']);
  git(['config', 'user.email', 'orbit-tests@example.invalid']);
  git(['config', 'user.name', 'Orbit Tests']);

  const commit = (filename, body, subject) => {
    writeFileSync(join(root, filename), body, 'utf8');
    git(['add', '--', filename]);
    git(['-c', 'core.hooksPath=.fixture-hooks', 'commit', '-m', subject]);
    return git(['rev-parse', 'HEAD']).toLowerCase();
  };

  commit('base.txt', 'base\n', 'base');
  const ancestor = commit('ancestor.txt', 'ancestor\n', '[Orbit] Prompt #7029 — direct ancestor fixture');

  git(['switch', '-c', 'original-patch']);
  const originalPatch = commit('patch.txt', 'equivalent content\n', '[Orbit] Prompt #6955 — original hash');
  git(['switch', 'master']);
  writeFileSync(join(root, 'patch.txt'), 'equivalent content\n', 'utf8');
  git(['add', '--', 'patch.txt']);
  git(['-c', 'core.hooksPath=.fixture-hooks', 'commit', '-m', '[Orbit] Reapply sanitized patch']);

  git(['switch', '-c', 'incidental-only']);
  commit('incidental.txt', 'incidental\n', '[Orbit] Prompt #81230 — incidental larger number');
  git(['switch', 'master']);
  const subjectOnly = commit('subject.txt', 'subject proof\n', '[Orbit] Prompt #8123 — subject-only proof');

  git(['switch', '-c', 'absent-work']);
  const absent = commit('absent.txt', 'not on master\n', '[Orbit] Prompt #9001 — absent work');
  git(['switch', 'master']);

  return { root, git, ancestor, originalPatch, subjectOnly, absent };
}

function fixtureDb(rows) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      status TEXT,
      report_status TEXT,
      integration_push_state TEXT,
      push_error TEXT,
      push_confirmed_at TEXT,
      updated_at TEXT,
      integrated_commit_hash TEXT,
      commit_verified_hash TEXT,
      reported_commit_hash TEXT,
      run_commit_hash TEXT
    );
  `);
  const insert = db.prepare(`INSERT INTO prompts (
    id, project, prompt_number, authoritative_prompt_number, status,
    report_status, integration_push_state, push_error, updated_at,
    integrated_commit_hash, commit_verified_hash, reported_commit_hash, run_commit_hash
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'before', ?, ?, ?, ?)`);
  for (const row of rows) {
    insert.run(
      row.id, row.project || 'fixture', row.promptNumber, row.promptNumber, row.status || 'partial',
      row.reportStatus || 'Partial', row.pushState || 'integrated-awaiting-push',
      row.pushError === undefined ? 'stale error' : row.pushError,
      row.integrated || null, row.verified || null, row.reported || null, row.run || null,
    );
  }
  return db;
}

function runGit(projectRoot, args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: projectRoot,
    env: cleanGitEnv(),
    encoding: 'utf8',
    windowsHide: true,
    input: options.input,
  });
  return {
    status: Number.isInteger(result.status) ? result.status : -1,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || result.error?.message || ''),
  };
}

test('ancestor, re-committed patch, and exact prompt subject heal while absent and substring cases remain flagged', async () => {
  const repo = fixtureRepo();
  const db = fixtureDb([
    { id: 1, promptNumber: '7029', verified: repo.ancestor },
    { id: 2, promptNumber: '6955', integrated: repo.originalPatch },
    { id: 3, promptNumber: '8123', reported: repo.absent },
    { id: 4, promptNumber: '9001', run: repo.absent },
    { id: 5, promptNumber: '8123', status: 'running', verified: repo.subjectOnly },
    { id: 6, promptNumber: '8123', reportStatus: 'Shipped', pushState: 'pushed', pushError: null, verified: repo.subjectOnly },
    { id: 7, project: 'fixture-two', promptNumber: '7029', verified: repo.ancestor },
  ]);
  try {
    const refsBefore = repo.git(['show-ref']);
    const gitCalls = [];
    const observedRunGit = (projectRoot, args, options) => {
      gitCalls.push([...args]);
      return runGit(projectRoot, args, options);
    };
    const projects = {
      fixture: { path: repo.root, canonicalBranch: 'master' },
      'fixture-two': { path: repo.root, canonicalBranch: 'master' },
    };
    // #7240 — the reconciler is a read-only REPORT. There is no dryRun mode
    // any more because there is no writer to suppress.
    const first = await reconcileCanonicalContainment({
      db,
      projects,
      runGit: observedRunGit,
    });
    assert.equal(first.scanned, 5);
    assert.equal(first.contained, 4);
    assert.equal(first.notContained, 1);
    assert.equal(first.changed, undefined, 'a report has no change accounting');

    // It reports containment and writes nothing: the rows keep the exact
    // columns they were inserted with, report_status included.
    for (const id of [1, 2, 3, 7]) {
      const row = db.prepare('SELECT report_status, integration_push_state, push_error FROM prompts WHERE id = ?').get(id);
      assert.deepEqual({ ...row }, { report_status: 'Partial', integration_push_state: 'integrated-awaiting-push', push_error: 'stale error' });
    }
    assert.equal(first.rows.find(row => row.id === 1).proof.method, 'commit-ancestor');
    assert.equal(first.rows.find(row => row.id === 2).proof.method, 'equivalent-patch-id');
    assert.equal(first.rows.find(row => row.id === 3).proof.method, 'prompt-subject-token');

    const absent = db.prepare('SELECT report_status, integration_push_state, push_error FROM prompts WHERE id = 4').get();
    assert.deepEqual({ ...absent }, { report_status: 'Partial', integration_push_state: 'integrated-awaiting-push', push_error: 'stale error' });
    assert.equal(db.prepare('SELECT report_status FROM prompts WHERE id = 5').get().report_status, 'Partial', 'non-terminal rows are excluded');
    assert.equal(repo.git(['show-ref']), refsBefore, 'the reconciliation must not mutate branches or refs');
    assert.ok(gitCalls.every(args => ['rev-parse', 'cherry', 'log'].includes(args[0])), 'only read-only Git commands are allowed');

    // Nothing was labelled, so the same rows are still candidates on a second
    // pass and the second pass still writes nothing.
    const second = await reconcileCanonicalContainment({
      db,
      projects,
      runGit: observedRunGit,
    });
    assert.deepEqual({ scanned: second.scanned, contained: second.contained }, { scanned: 5, contained: 4 });
  } finally {
    db.close();
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('the hourly maintenance child and one-shot CLI invoke the same reconciler', () => {
  const scheduled = readFileSync(new URL('../scripts/verdict-integrity-scan.mjs', import.meta.url), 'utf8');
  const oneShot = readFileSync(new URL('../scripts/reconcile-canonical-containment.mjs', import.meta.url), 'utf8');
  assert.match(scheduled, /reconcileCanonicalContainment\(\{/);
  assert.match(oneShot, /reconcileCanonicalContainment\(\{/);
  assert.match(oneShot, /--project/);
});

test('prompt number matching rejects incidental numeric substrings', async () => {
  const repo = fixtureRepo();
  const db = fixtureDb([{ id: 1, promptNumber: '8123', reported: repo.absent }]);
  try {
    const result = await reconcileCanonicalContainment({
      db,
      projects: { fixture: { path: repo.root, canonicalBranch: 'incidental-only' } },
      runGit,
    });
    assert.equal(result.contained, 0);
    assert.equal(result.notContained, 1);
    assert.equal(db.prepare('SELECT report_status FROM prompts WHERE id = 1').get().report_status, 'Partial');
  } finally {
    db.close();
    rmSync(repo.root, { recursive: true, force: true });
  }
});
