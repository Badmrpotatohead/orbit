// #7177a — a rejected push must be reconciled against what actually landed
// before the row is recorded as stranded. Reproduces #7133: a push rejected
// (e.g. by the pre-push hook) while the identical patch lands under a
// different hash via a separate process must settle to the landed commit,
// not strand on the abandoned one.
//
// Run via ELECTRON_RUN_AS_NODE (node:sqlite fallback keeps plain node
// working; the better-sqlite3 native module here is built for Electron's ABI).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ensureIntegrationTransactionSchema } from '../src/worktree-run-integration.js';
import {
  ensureStrandedRecoverySchema,
  recoverStrandedPublicationRows,
} from '../src/stranded-publication-recovery.js';
import { resolveAuthoritativePublication } from '../src/authoritative-publication-resolver.js';

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key)
      || ['GIT_INDEX_FILE', 'ORBIT_RUN_TOKEN', 'ORBIT_RUN_STATE_DIR', 'ORBIT_RUN_LINEAGE_DIR'].includes(key)) {
      delete env[key];
    }
  }
  return env;
}

function rawGitRunner(workRoot) {
  return async (projectRoot, args, options = {}) => {
    try {
      const stdout = execFileSync('git', args, {
        cwd: projectRoot || workRoot,
        env: cleanGitEnv(),
        encoding: 'utf8',
        windowsHide: true,
        input: options.input,
        timeout: options.timeout || 60_000,
      }).trim();
      return { ok: true, status: 0, stdout, stderr: '' };
    } catch (error) {
      return {
        ok: false,
        status: Number.isInteger(error.status) ? error.status : -1,
        stdout: String(error.stdout || ''),
        stderr: String(error.stderr || error.message || 'git failed'),
      };
    }
  };
}

// Wraps the real git runner but rejects the exact push of `blockedCommit`,
// simulating a pre-push hook that blocks a specific push once.
function preHookRejectingRunner(workRoot, blockedCommit) {
  const real = rawGitRunner(workRoot);
  let blocked = false;
  return async (projectRoot, args, options = {}) => {
    if (!blocked && args[0] === 'push' && args.some(arg => String(arg).startsWith(`${blockedCommit}:`))) {
      blocked = true;
      return {
        ok: false, status: 1, stdout: '',
        stderr: `! [remote rejected] ${blockedCommit} -> master (pre-push hook declined)`,
      };
    }
    return real(projectRoot, args, options);
  };
}

function insertRow(db, { id, project, commitHash }) {
  db.prepare(`
    INSERT INTO prompts (id, prompt_number, authoritative_prompt_number, project, status, verdict,
      integration_push_state, integrated_commit_hash, push_confirmed_at, push_result, push_error, updated_at)
    VALUES (?, ?, ?, ?, 'completed', 'shipped', 'integrated-awaiting-push', ?, NULL, NULL, NULL, '2026-09-05 19:37:00')
  `).run(id, String(id), String(id), project, commitHash);
  db.prepare(`
    INSERT INTO run_integration_transactions (
      queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
      integrated_commit_hash, state, created_at, updated_at)
    VALUES (?, ?, 'refs/heads/master', 'run/branch', ?, ?, ?, 'row_recorded', '2026-09-05 19:30:00', '2026-09-05 19:37:00')
  `).run(id, project, commitHash, commitHash, commitHash);
}

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      project TEXT,
      status TEXT,
      verdict TEXT,
      integration_push_state TEXT,
      integrated_commit_hash TEXT,
      push_confirmed_at TEXT,
      push_result TEXT,
      push_error TEXT,
      run_commit_hash TEXT,
      updated_at TEXT
    );
  `);
  ensureIntegrationTransactionSchema(db);
  ensureStrandedRecoverySchema(db);
  return db;
}

function buildFixture(sandbox) {
  const bareRoot = join(sandbox, 'origin.git');
  const workRoot = join(sandbox, 'work');
  execFileSync('git', ['init', '--bare', bareRoot], { env: cleanGitEnv(), windowsHide: true });
  mkdirSync(join(workRoot, 'src'), { recursive: true });
  const git = rawGitRunner(workRoot);
  const run = (args) => execFileSync('git', args, { cwd: workRoot, env: cleanGitEnv(), encoding: 'utf8', windowsHide: true }).trim();
  run(['init']);
  run(['config', 'user.email', 'orbit-tests@example.com']);
  run(['config', 'user.name', 'Orbit Tests']);
  writeFileSync(join(workRoot, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(workRoot, 'src', 'server.js'), 'export const boot = true;\n');
  run(['add', '--', 'package.json', 'src/server.js']);
  run(['commit', '-m', 'base']);
  run(['remote', 'add', 'origin', bareRoot]);
  run(['push', '-u', 'origin', 'master']);
  return { workRoot, bareRoot, run, git };
}

test('a push rejected while the identical patch already landed under another hash settles to the landed commit', async () => {
  const sandbox = mkdtempSync(join(process.cwd(), '.tmp-stranded-push-rejection-7177a-'));
  try {
    const { workRoot, run } = buildFixture(sandbox);

    // The row's own commit: never reaches origin under this hash — the push
    // attempt below is intercepted to simulate a rejection (e.g. pre-push
    // hook), mirroring #7133's `push_error: "...was rejected: [pre-push"`.
    writeFileSync(join(workRoot, 'src', 'server.js'), 'export const boot = 1;\n');
    run(['add', '--', 'src/server.js']);
    run(['commit', '-m', 'X: rejected attempt']);
    const rowCommit = run(['rev-parse', 'HEAD']).trim();

    // The identical work, re-committed under a new SHA by a separate process,
    // lands on origin/master for real.
    run(['reset', '--hard', 'HEAD~1']);
    writeFileSync(join(workRoot, 'src', 'server.js'), 'export const boot = 1;\n');
    run(['add', '--', 'src/server.js']);
    run(['commit', '-m', 'Y: re-committed and landed']);
    const landedCommit = run(['rev-parse', 'HEAD']).trim();
    run(['push', 'origin', 'master']);
    assert.notEqual(rowCommit, landedCommit, 'the two commits must carry different hashes to exercise patch equivalence');

    // Bring the row's own (rejected) commit back onto local master so this
    // row's `onCanonical` check (ancestor of the LOCAL canonical ref) is true
    // — the exact condition under which the push-rejected path runs.
    run(['reset', '--hard', rowCommit]);

    const db = makeDb();
    insertRow(db, { id: 1, project: 'fixture', commitHash: rowCommit });

    const runGit = preHookRejectingRunner(workRoot, rowCommit);
    const summary = await recoverStrandedPublicationRows({
      db,
      projects: { fixture: { path: workRoot, gitPublish: { mode: 'push-upstream', branch: 'master' } } },
      runGit,
      fetchUpstream: true,
    });

    assert.equal(summary.scanned, 1, JSON.stringify(summary.rows));
    assert.equal(summary.healed, 1, JSON.stringify(summary.rows));
    assert.equal(summary.named, 0, JSON.stringify(summary.rows));
    assert.match(summary.rows[0].reason, /canonical-patch-equivalence proves commit/);
    assert.match(summary.rows[0].reason, new RegExp(landedCommit));

    const row = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
    assert.equal(row.integration_push_state, 'pushed', JSON.stringify(row));
    assert.ok(row.push_confirmed_at, 'the slot-holding condition (push_confirmed_at IS NULL) must clear');
    assert.equal(row.integrated_commit_hash, landedCommit, 'the row must track the commit that actually landed, not the abandoned one');
    assert.equal(row.push_error, null);
    assert.match(row.push_result, /integration-publication-confirmed-equivalent-after-push-rejection/);
    assert.match(row.push_result, new RegExp(rowCommit));

    const tx = db.prepare('SELECT * FROM run_integration_transactions WHERE queue_row_id = 1').get();
    assert.equal(tx.state, 'complete', JSON.stringify(tx));
    assert.equal(tx.integrated_commit_hash, landedCommit, 'the transaction must settle to the landed commit');

    const log = db.prepare('SELECT outcome, reason FROM stranded_publication_recovery_log WHERE queue_row_id = 1').get();
    assert.equal(log.outcome, 'healed');
    assert.match(log.reason, new RegExp(landedCommit));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('a genuinely unpublished rejection still strands, and the record states the equivalence check ran and found nothing', async () => {
  const sandbox = mkdtempSync(join(process.cwd(), '.tmp-stranded-push-rejection-7177a-negative-'));
  try {
    const { workRoot, run } = buildFixture(sandbox);
    writeFileSync(join(workRoot, 'src', 'server.js'), 'export const boot = 1;\n');
    run(['add', '--', 'src/server.js']);
    run(['commit', '-m', 'never lands anywhere']);
    const rowCommit = run(['rev-parse', 'HEAD']).trim();

    const db = makeDb();
    insertRow(db, { id: 1, project: 'fixture', commitHash: rowCommit });

    const runGit = preHookRejectingRunner(workRoot, rowCommit);
    const summary = await recoverStrandedPublicationRows({
      db,
      projects: { fixture: { path: workRoot, gitPublish: { mode: 'push-upstream', branch: 'master' } } },
      runGit,
      fetchUpstream: true,
    });

    assert.equal(summary.healed, 0, JSON.stringify(summary.rows));
    assert.equal(summary.named, 1, JSON.stringify(summary.rows));
    assert.match(summary.rows[0].reason, /was rejected/);
    assert.match(summary.rows[0].reason, /canonical-patch-equivalence check ran against .* and found no equivalent commit/);

    const row = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
    assert.equal(row.integration_push_state, 'integrated-awaiting-push');
    assert.equal(row.push_confirmed_at, null);
    assert.match(row.push_error, /canonical-patch-equivalence check ran against .* and found no equivalent commit/);

    const tx = db.prepare('SELECT * FROM run_integration_transactions WHERE queue_row_id = 1').get();
    assert.equal(tx.state, 'row_recorded', 'an unproven row must not be advanced to complete');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('a patch-equivalent commit that authoritative resolution cannot confirm as an ancestor is rejected as evidence', async () => {
  const sandbox = mkdtempSync(join(process.cwd(), '.tmp-stranded-push-rejection-7177a-unproven-'));
  try {
    const { workRoot, run } = buildFixture(sandbox);

    writeFileSync(join(workRoot, 'src', 'server.js'), 'export const boot = 1;\n');
    run(['add', '--', 'src/server.js']);
    run(['commit', '-m', 'X: rejected attempt']);
    const rowCommit = run(['rev-parse', 'HEAD']).trim();

    run(['reset', '--hard', 'HEAD~1']);
    writeFileSync(join(workRoot, 'src', 'server.js'), 'export const boot = 1;\n');
    run(['add', '--', 'src/server.js']);
    run(['commit', '-m', 'Y: patch-identical, really landed']);
    const landedCommit = run(['rev-parse', 'HEAD']).trim();
    run(['push', 'origin', 'master']);
    run(['reset', '--hard', rowCommit]);

    const db = makeDb();
    insertRow(db, { id: 1, project: 'fixture', commitHash: rowCommit });

    const runGit = preHookRejectingRunner(workRoot, rowCommit);
    // Patch-identity finds `landedCommit` inside the fetched canonical
    // window (it is genuinely there); this fake authority disagrees for the
    // specific candidate, exercising the required second, independent proof
    // gate — construction of the window alone is never sufficient license to
    // record a commit as published.
    const resolvePublication = async (opts) => {
      const real = await resolveAuthoritativePublication({ ...opts });
      if (opts.candidateCommit === landedCommit) {
        return {
          ...real,
          verdict: 'not_integrated',
          confirmed: false,
          evidence: { ...real.evidence, ancestryResult: { authoritative: { outcome: 'not-ancestor' } } },
        };
      }
      return real;
    };

    const summary = await recoverStrandedPublicationRows({
      db,
      projects: { fixture: { path: workRoot, gitPublish: { mode: 'push-upstream', branch: 'master' } } },
      runGit,
      resolvePublication,
      fetchUpstream: true,
    });

    assert.equal(summary.healed, 0, JSON.stringify(summary.rows));
    assert.equal(summary.named, 1, JSON.stringify(summary.rows));
    assert.match(summary.rows[0].reason, new RegExp(`found commit ${landedCommit}, but it is not confirmed as an ancestor`));

    const row = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
    assert.equal(row.integration_push_state, 'integrated-awaiting-push');
    assert.notEqual(row.integrated_commit_hash, landedCommit, 'an unproven candidate must never be recorded as published');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
