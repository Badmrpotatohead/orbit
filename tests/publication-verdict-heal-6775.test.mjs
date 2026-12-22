import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { recoverStrandedPublicationRows } from '../src/stranded-publication-recovery.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key)) delete env[key];
  }
  return env;
}

function repoFixture() {
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'publication-verdict-heal-6775-'));
  const remote = join(root, 'origin.git');
  const work = join(root, 'work');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', remote], { env: cleanGitEnv(), windowsHide: true });
  mkdirSync(work, { recursive: true });
  const git = args => execFileSync('git', args, {
    cwd: work,
    env: cleanGitEnv(),
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'orbit-tests@example.com']);
  git(['config', 'user.name', 'Orbit Tests']);
  writeFileSync(join(work, 'proof.txt'), 'base\n');
  git(['add', '--', 'proof.txt']);
  git(['commit', '-m', 'base']);
  git(['remote', 'add', 'origin', remote]);
  git(['push', '-u', 'origin', 'main']);
  git(['branch', 'master']);
  writeFileSync(join(work, 'proof.txt'), 'q10999 shipped\n');
  git(['add', '--', 'proof.txt']);
  git(['commit', '-m', '[Orbit] Prompt #6775 — q10999 publication proof']);
  const publishedCommit = git(['rev-parse', 'HEAD']).toLowerCase();
  git(['push', 'origin', 'main']);
  git(['switch', '-c', 'local-only']);
  writeFileSync(join(work, 'local-only.txt'), 'not published\n');
  git(['add', '--', 'local-only.txt']);
  git(['commit', '-m', 'local only']);
  const localOnlyCommit = git(['rev-parse', 'HEAD']).toLowerCase();
  git(['switch', 'main']);
  return { root, remote, work, git, publishedCommit, localOnlyCommit };
}

function databaseFixture({ publishedCommit, localOnlyCommit }) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      project TEXT,
      status TEXT,
      verdict TEXT,
      report_status TEXT,
      terminal_reason TEXT,
      integrated_commit_hash TEXT,
      integration_push_state TEXT,
      push_confirmed_at TEXT,
      push_result TEXT,
      push_error TEXT,
      run_commit_hash TEXT,
      updated_at TEXT
    );
    CREATE TABLE run_integration_transactions (
      queue_row_id INTEGER PRIMARY KEY,
      state TEXT,
      canonical_ref TEXT,
      integrated_commit_hash TEXT,
      publication_evidence TEXT
    );
    CREATE TABLE stranded_publication_recovery_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL,
      project TEXT,
      outcome TEXT NOT NULL,
      category TEXT,
      reason TEXT NOT NULL,
      evidence_json TEXT,
      healed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const insertPrompt = db.prepare(`INSERT INTO prompts (
    id, prompt_number, authoritative_prompt_number, project, status, verdict,
    report_status, terminal_reason, integrated_commit_hash, integration_push_state,
    push_confirmed_at, push_result, push_error, run_commit_hash, updated_at
  ) VALUES (?, ?, ?, 'fixture', 'failed', 'failed', 'Failed', ?, ?, 'pushed', ?, '{}', NULL, ?, ?)`);
  const insertTransaction = db.prepare(`INSERT INTO run_integration_transactions
    (queue_row_id, state, canonical_ref, integrated_commit_hash, publication_evidence)
    VALUES (?, ?, 'refs/heads/main', ?, NULL)`);
  insertPrompt.run(10999, '6775', '6775', JSON.stringify({ state: 'WORK_NOT_INTEGRATED' }), publishedCommit, 'confirmed', publishedCommit, 'before');
  insertTransaction.run(10999, 'complete', publishedCommit);
  insertPrompt.run(11000, '6775', '6775', JSON.stringify({ state: 'WORK_NOT_INTEGRATED' }), localOnlyCommit, 'confirmed', localOnlyCommit, 'before');
  insertTransaction.run(11000, 'complete', localOnlyCommit);
  insertPrompt.run(11001, '6775', '6775', JSON.stringify({ state: 'WORK_NOT_INTEGRATED' }), publishedCommit, 'confirmed', publishedCommit, 'before');
  insertTransaction.run(11001, 'row_recorded', publishedCommit);
  const recordPriorProof = db.prepare(`INSERT INTO stranded_publication_recovery_log
    (queue_row_id, project, outcome, category, reason, evidence_json, healed_at, updated_at)
    VALUES (?, 'fixture', 'healed', 'integration-publication-confirmed', 'prior ancestry confirmation', ?, 'before', 'before')`);
  recordPriorProof.run(10999, JSON.stringify({ commit: publishedCommit, upstreamRef: 'origin/main' }));
  recordPriorProof.run(11000, JSON.stringify({ commit: localOnlyCommit, upstreamRef: 'origin/main' }));
  return db;
}

function runGit(projectRoot, args, options = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd: projectRoot,
      env: cleanGitEnv(),
      encoding: 'utf8',
      windowsHide: true,
      timeout: options.timeout || options.timeoutMs || 60_000,
    }).trim();
    return { ok: true, status: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      ok: false,
      status: Number.isInteger(error.status) ? error.status : -1,
      stdout: String(error.stdout || ''),
      stderr: String(error.stderr || error.message || ''),
    };
  }
}

test('q10999-style false FAILED heals only after authoritative ancestry on the actual main branch', async () => {
  const repo = repoFixture();
  const db = databaseFixture(repo);
  const writes = [];
  try {
    const summary = await recoverStrandedPublicationRows({
      db,
      projects: {
        fixture: {
          path: repo.work,
          gitPublish: { mode: 'push-upstream', remote: 'origin' },
        },
      },
      runGit,
      rederiveVerdict: (rowId, verdict, options) => {
        writes.push({ rowId, verdict, options });
        db.prepare(`UPDATE prompts
          SET status = 'completed', verdict = 'shipped', report_status = 'Shipped',
              terminal_reason = ? WHERE id = ?`)
          .run(JSON.stringify(options.terminalReason), Number(rowId));
        return { changed: true, applied: true };
      },
    });

    assert.equal(summary.scanned, 2, 'the unsettled transaction is outside the bounded sweep');
    assert.equal(summary.verdictHealed, 1);
    assert.equal(writes.length, 1, 'no verdict writer call is made without remote ancestry proof');
    assert.equal(writes[0].rowId, 10999);
    assert.equal(writes[0].verdict, 'shipped');
    assert.equal(writes[0].options.source, 'git_truth_reconciler');
    assert.equal(writes[0].options.correctionReason, 'canonical_git_contradiction');
    assert.equal(writes[0].options.evidence.gitTruthVerification.canonicalRef, 'refs/remotes/origin/main');
    assert.equal(db.prepare('SELECT verdict FROM prompts WHERE id = 10999').get().verdict, 'shipped');
    assert.equal(db.prepare('SELECT verdict FROM prompts WHERE id = 11000').get().verdict, 'failed');
    assert.equal(db.prepare('SELECT verdict FROM prompts WHERE id = 11001').get().verdict, 'failed');
  } finally {
    db.close();
    rmSync(repo.root, { recursive: true, force: true });
  }
});
