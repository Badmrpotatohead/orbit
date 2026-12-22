import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkCommitAgainstCanonicalBranch,
  INTEGRATION_CONTENT_STATES,
  runIntegrationContentAudit,
} from '../src/integration-content-audit.js';
import { git } from './helpers/git.mjs';

// Cadenze API and Sivants API integrate onto `main` and configure no
// canonicalBranch. The audit used to assume `master`, so every one of their
// rows settled as "Merge check inconclusive — refs/remotes/origin/master is
// missing". The target must come from origin/HEAD, then main, then master.

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
const fixtureRoot = mkdtempSync(join(scratch, 'integration-content-main-'));
after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

function initRepo(dir, branch) {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', branch]);
  git(dir, ['config', 'user.name', 'Orbit Test']);
  git(dir, ['config', 'user.email', 'orbit-test@example.invalid']);
}

function commitFile(dir, name, value, subject) {
  writeFileSync(join(dir, name), value, 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', subject]);
  return git(dir, ['rev-parse', 'HEAD']);
}

// A cloned `main` repo: origin/HEAD -> origin/main, no master anywhere.
const seed = join(fixtureRoot, 'seed');
initRepo(seed, 'main');
commitFile(seed, 'base.txt', 'base\n', 'base');
const upstream = join(fixtureRoot, 'upstream.git');
git(fixtureRoot, ['clone', '--bare', seed, upstream]);
const clone = join(fixtureRoot, 'clone');
git(fixtureRoot, ['clone', upstream, clone]);
git(clone, ['config', 'user.name', 'Orbit Test']);
git(clone, ['config', 'user.email', 'orbit-test@example.invalid']);
const landed = commitFile(clone, 'work.txt', 'implementation\n', '[Orbit] Prompt #57 — work');
git(clone, ['push', 'origin', 'main']);

// A local-only `main` repo with no remote at all.
const localOnly = join(fixtureRoot, 'local-only');
initRepo(localOnly, 'main');
commitFile(localOnly, 'base.txt', 'base\n', 'base');
const localLanded = commitFile(localOnly, 'work.txt', 'implementation\n', '[Orbit] Prompt #58 — work');

test('report settle resolves origin/main from origin/HEAD when no branch is configured', async () => {
  const result = await checkCommitAgainstCanonicalBranch({ projectRoot: clone, commitHash: landed, project: {} });
  assert.equal(result.targetRef, 'refs/remotes/origin/main');
  assert.equal(result.state, INTEGRATION_CONTENT_STATES.MERGED);
});

test('local-only main repo falls back to refs/heads/main', async () => {
  const result = await checkCommitAgainstCanonicalBranch({ projectRoot: localOnly, commitHash: localLanded, project: {} });
  assert.equal(result.targetRef, 'refs/heads/main');
  assert.equal(result.state, INTEGRATION_CONTENT_STATES.MERGED);
});

test('an explicitly configured branch still wins and still reports when missing', async () => {
  const result = await checkCommitAgainstCanonicalBranch({ projectRoot: clone, commitHash: landed, project: { canonicalBranch: 'release' } });
  assert.equal(result.state, INTEGRATION_CONTENT_STATES.UNDETERMINED);
  assert.equal(result.targetRef, 'refs/remotes/origin/release');
});

test('background audit settles a main-repo row as merged instead of inconclusive', async () => {
  const db = new Database(':memory:');
  after(() => db.close());
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      status TEXT,
      verdict TEXT,
      completed_at TEXT,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      integration_method TEXT,
      integration_content_state TEXT,
      integration_content_checked_at TEXT,
      integration_content_target_ref TEXT,
      integration_content_target_hash TEXT,
      integration_content_input_hash TEXT,
      integration_content_evidence TEXT,
      integration_content_attempts INTEGER,
      integration_content_undetermined_attempts INTEGER,
      integration_content_next_retry_at TEXT,
      integration_content_parked_at TEXT
    );
  `);
  // Seed the row exactly as the old code left it: undetermined, no target hash.
  db.prepare(`
    INSERT INTO prompts (
      id, project, prompt_number, status, verdict, completed_at,
      reported_commit_hash, integrated_commit_hash, integration_method,
      integration_content_state, integration_content_target_ref
    ) VALUES (1, 'cadenze-api', '57', 'completed', 'partial', '2026-09-24T00:00:00.000Z', ?, ?, 'cherry_pick',
      'undetermined', 'refs/remotes/origin/master')
  `).run(landed, landed);

  const result = await runIntegrationContentAudit({
    db,
    projects: { 'cadenze-api': { path: clone } },
    project: 'cadenze-api',
    checkTargets: true,
  });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].targetRef, 'refs/remotes/origin/main');
  assert.equal(result.results[0].state, INTEGRATION_CONTENT_STATES.MERGED);
  const row = db.prepare('SELECT integration_content_state, integration_content_target_ref FROM prompts WHERE id = 1').get();
  assert.equal(row.integration_content_state, INTEGRATION_CONTENT_STATES.MERGED);
  assert.equal(row.integration_content_target_ref, 'refs/remotes/origin/main');
});
