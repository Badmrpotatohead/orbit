// [Orbit] Prompt #7231 — Canonical containment must not overwrite the
// agent's reported status.
//
// report_status records what the AGENT reported (see the comment near
// applyCanonicalVerdict in src/queue.js). Canonical containment is a fact
// about the commit graph, not a report.
//
// #7240 went further and deleted the reconciler's prompt-row writer
// (`applyContainedLabel`) outright: this pass is now a READ-ONLY report. The
// test therefore asserts the stronger property — no column of any prompt row
// changes at all — while still proving the pass sees and reports containment.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  const root = mkdtempSync(join(scratchRoot, 'canonical-containment-report-7231-'));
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

  const partialCommit = commit('partial.txt', 'partial\n', '[Orbit] Prompt #7212 — partial containment fixture');
  const failedCommit = commit('failed.txt', 'failed\n', '[Orbit] Prompt #7159 — failed containment fixture');
  const nullReportCommit = commit('null.txt', 'null report\n', '[Orbit] Prompt #7160 — null report fixture');
  const shippedCommit = commit('shipped.txt', 'shipped\n', '[Orbit] Prompt #7161 — already shipped fixture');

  return { root, git, partialCommit, failedCommit, nullReportCommit, shippedCommit };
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
    report_status, integration_push_state, push_error, push_confirmed_at, updated_at,
    integrated_commit_hash, commit_verified_hash, reported_commit_hash, run_commit_hash
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'before', ?, ?, ?, ?)`);
  for (const row of rows) {
    insert.run(
      row.id, row.project || 'fixture', row.promptNumber, row.promptNumber, row.status || 'partial',
      row.reportStatus === undefined ? 'Partial' : row.reportStatus,
      row.pushState || 'integrated-awaiting-push',
      row.pushError === undefined ? 'stale error' : row.pushError,
      row.pushConfirmedAt || null,
      row.verified || null, null, null, null,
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

test('canonical containment is a read-only report and writes no prompt column (7231)', async () => {
  const repo = fixtureRepo();
  const db = fixtureDb([
    { id: 101, promptNumber: '7212', status: 'partial', reportStatus: 'Partial', verified: repo.partialCommit },
    { id: 102, promptNumber: '7159', status: 'failed', reportStatus: 'Failed', verified: repo.failedCommit },
    { id: 103, promptNumber: '7160', status: 'partial', reportStatus: null, verified: repo.nullReportCommit },
    {
      id: 104, promptNumber: '7161', status: 'completed', reportStatus: 'Shipped',
      pushState: 'pushed', pushError: null, pushConfirmedAt: '2026-01-01T00:00:00.000Z',
      verified: repo.shippedCommit,
    },
  ]);
  try {
    const projects = { fixture: { path: repo.root, canonicalBranch: 'master' } };
    const columns = 'id, report_status, integration_push_state, push_confirmed_at, push_error, updated_at';
    const snapshot = () => db.prepare(`SELECT ${columns} FROM prompts ORDER BY id`).all();
    const before = snapshot();

    const result = await reconcileCanonicalContainment({ db, projects, runGit });

    // (a) the pass OBSERVES containment for the three candidate rows.
    assert.equal(result.scanned, 3, 'the already-pushed/shipped row is not a candidate');
    assert.equal(result.contained, 3);
    const outcomesById = new Map(result.rows.map(row => [row.id, row]));
    for (const id of [101, 102, 103]) {
      assert.equal(outcomesById.get(id).outcome, 'contained');
      assert.ok(outcomesById.get(id).proof, 'the report names its containment proof');
    }

    // (b) and writes NOTHING. Not report_status, not integration_push_state,
    // not push_confirmed_at, not push_error, not even updated_at.
    assert.deepEqual(snapshot(), before, 'the containment report must not write any prompt column');

    // (c) there is no `changed`/`wouldChange` accounting left to report,
    // because there is no writer.
    assert.equal(result.changed, undefined);
    assert.equal(result.wouldChange, undefined);

    // (d) re-running is identical: the same rows are still candidates (nothing
    // was labelled) and still nothing is written.
    const second = await reconcileCanonicalContainment({ db, projects, runGit });
    assert.equal(second.scanned, 3);
    assert.equal(second.contained, 3);
    assert.deepEqual(snapshot(), before);
  } finally {
    db.close();
    rmSync(repo.root, { recursive: true, force: true });
  }
});
