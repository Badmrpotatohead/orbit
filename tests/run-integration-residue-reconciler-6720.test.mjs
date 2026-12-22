// Residue reconciliation for parked run-integration transactions.
//
// `janitorIntegrationTransactions` correctly RETAINS any transaction carrying
// an integrated commit rather than closing it from its own logged outcome, so a
// transaction left in 'pushed'/'row_recorded' on an already-terminal row is
// never closed by anything: every sweep re-reads it forever (24 such rows in
// `blc` on 2026-08-27). The reconciler closes exactly those, and only when Git
// proves the work is on canonical — including the patch-twin case #6710 made
// explicit, where a cherry-pick onto a moved base necessarily carries a
// different hash.
//
// What must hold, forever:
//   • proven-on-canonical residue advances to 'complete' with an append-only
//     evidence event naming the source, the proving commit, and the check;
//   • unprovable residue is left byte-for-byte alone;
//   • the terminal row's status and verdict are never touched;
//   • the per-pass bound is respected;
//   • every Git probe is asynchronous, so nothing reachable from a timer root
//     can spawn Git synchronously.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './helpers/sqlite.mjs';

import { ensureIntegrationTransactionSchema } from '../src/worktree-run-integration.js';
import { readStoredRunIntegrationRows } from '../src/run-truth.js';
import {
  RESIDUE_RECONCILER_EVENT,
  RESIDUE_RECONCILER_SOURCE,
  RESIDUE_RECONCILE_LIMIT_PER_PASS,
  observedReachabilityFacts,
  reconcileResidueIntegrationTransactions,
} from '../src/run-integration-residue-reconciler.js';

const TEST_ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-residue-reconciler-')));
const PREVIOUS_DISABLE_GIT_HOOKS = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
after(() => {
  if (PREVIOUS_DISABLE_GIT_HOOKS == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = PREVIOUS_DISABLE_GIT_HOOKS;
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

function gitSpawn(cwd, args, { allowFailure = false, input } = {}) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  delete childEnv.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete childEnv[`GIT_CONFIG_KEY_${i}`];
    delete childEnv[`GIT_CONFIG_VALUE_${i}`];
  }
  delete childEnv.GIT_CONFIG_COUNT;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024, ...(input == null ? {} : { input }),
  });
  if (!allowFailure) {
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  }
  return { status: result.status, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
}

function git(cwd, args, options = {}) {
  const result = gitSpawn(cwd, args, options);
  return { ...result, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

// The only Git the reconciler is ever given: asynchronous, and it records every
// call so a test can prove which probes ran.
function asyncRunner() {
  const calls = [];
  const runner = async (cwd, args, options = {}) => {
    calls.push(args.map(String));
    await new Promise(resolve => setTimeout(resolve, 1));
    const result = gitSpawn(cwd, args, { allowFailure: true, input: options?.input });
    return { ...result, ok: result.status === 0 };
  };
  return { runner, calls };
}

function fixture(prefix = 'residue-') {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'fixture.txt'), 'base\n');
  git(repo, ['add', '--', 'fixture.txt']);
  git(repo, ['commit', '-m', 'base']);

  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, prompt_number INTEGER,
    metadata TEXT, verdict TEXT, report_status TEXT, terminal_reason TEXT,
    completed_at TEXT, verdict_source TEXT, verdict_written_at TEXT
  )`);
  ensureIntegrationTransactionSchema(db);
  return {
    repo,
    db,
    close() {
      try { db.close(); } catch { /* already closed */ }
      rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    },
  };
}

/** Make a commit on a side branch, i.e. work that exists but is not on master. */
function sideBranchCommit(repo, { branch, content, subject }) {
  const master = git(repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
  git(repo, ['branch', '-f', branch, master]);
  const worktree = join(repo, '..', `wt-${branch}`);
  git(repo, ['worktree', 'add', worktree, branch]);
  writeFileSync(join(worktree, 'fixture.txt'), content);
  git(worktree, ['add', '--', 'fixture.txt']);
  git(worktree, ['commit', '-m', subject]);
  const commit = git(repo, ['rev-parse', `refs/heads/${branch}`]).stdout.toLowerCase();
  git(repo, ['worktree', 'remove', '--force', worktree]);
  return commit;
}

function seedResidue(db, {
  rowId, project = 'canary', promptNumber = 6720, status = 'completed', verdict = 'shipped',
  state = 'pushed', runCommit, integratedCommit, canonicalRef = 'refs/heads/master',
  observedTip, updatedAt = '2026-08-26T00:00:00.000Z',
}) {
  db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, metadata, verdict, report_status, completed_at)
    VALUES (?, ?, ?, ?, '{}', ?, ?, '2026-08-26T00:00:00.000Z')`)
    .run(rowId, project, status, promptNumber, verdict, status);
  db.prepare(`INSERT INTO run_integration_transactions
    (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
     integrated_commit_hash, integration_method, state, mutex_state, state_authority, outcome_log,
     created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'cherry_pick', ?, NULL, 'log', '[]', ?, ?)`)
    .run(rowId, project, canonicalRef, `run/q${rowId}`, runCommit,
      observedTip || integratedCommit, integratedCommit, state, updatedAt, updatedAt);
  return db.prepare('SELECT * FROM run_integration_transactions WHERE queue_row_id = ?').get(rowId);
}

function transactionRow(db, rowId) {
  return db.prepare('SELECT * FROM run_integration_transactions WHERE queue_row_id = ?').get(rowId);
}

function promptRow(db, rowId) {
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(rowId);
}

function outcomeEvents(row) {
  return JSON.parse(String(row.outcome_log || '[]'));
}

test('a residue transaction whose commit IS on canonical advances to complete with named evidence', async () => {
  const f = fixture('reachable-');
  try {
    // The work is genuinely on master.
    writeFileSync(join(f.repo, 'fixture.txt'), 'landed\n');
    git(f.repo, ['add', '--', 'fixture.txt']);
    git(f.repo, ['commit', '-m', '[Orbit] Prompt #6720 — landed work']);
    const landed = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    seedResidue(f.db, { rowId: 701, runCommit: landed, integratedCommit: landed, state: 'pushed' });
    const promptBefore = promptRow(f.db, 701);

    const { runner, calls } = asyncRunner();
    const summary = await reconcileResidueIntegrationTransactions({
      db: f.db, projectRootsBySlug: { canary: f.repo }, runGit: runner,
    });

    assert.equal(summary.inspected, 1);
    assert.equal(summary.unproven, 0);
    assert.equal(summary.skipped, 0);
    assert.deepEqual(summary.reconciled.map(item => item.queueRowId), [701]);
    assert.equal(summary.reconciled[0].check, 'ancestry');
    assert.equal(summary.reconciled[0].provingCommit, landed);

    const tx = transactionRow(f.db, 701);
    assert.equal(tx.state, 'complete');
    assert.ok(tx.completed_at, 'a complete transaction stamps completed_at');
    assert.equal(tx.integrated_commit_hash, landed, 'a reachable hash is never rewritten');

    // Evidence is append-only and names the source, the proof and the check.
    const events = outcomeEvents(tx);
    assert.equal(events.length, 2, 'the pre-existing log is preserved and appended to');
    const evidence = events.find(event => event.source === RESIDUE_RECONCILER_SOURCE);
    assert.ok(evidence, 'the reconciler recorded its evidence event');
    assert.equal(evidence.event, `logged_${RESIDUE_RECONCILER_EVENT}`);
    assert.equal(evidence.check, 'ancestry');
    assert.equal(evidence.provingCommit, landed);
    assert.equal(evidence.canonicalRef, 'refs/heads/master');
    assert.equal(evidence.parkedState, 'pushed');
    assert.equal(evidence.rewroteIntegratedCommitHash, false);
    assert.equal(events[events.length - 1].event, 'logged_complete', 'evidence precedes the advance it justifies');

    // The terminal row is untouched, field for field.
    assert.deepEqual(promptRow(f.db, 701), promptBefore);

    // Every probe went through the asynchronous runner.
    assert.ok(calls.length >= 2, `expected async Git probes, saw ${calls.length}`);
    assert.ok(calls.some(args => args[0] === 'rev-parse'), 'canonical tip was read');
    assert.ok(calls.some(args => args[0] === 'merge-base'), 'ancestry was proven');

    // Idempotent: the row is no longer residue.
    const rerun = await reconcileResidueIntegrationTransactions({
      db: f.db, projectRootsBySlug: { canary: f.repo }, runGit: runner,
    });
    assert.equal(rerun.inspected, 0);
    assert.deepEqual(rerun.reconciled, []);
  } finally { f.close(); }
});

test('a residue transaction whose commit is NOT reachable is left byte-for-byte alone', async () => {
  const f = fixture('unreachable-');
  try {
    const stranded = sideBranchCommit(f.repo, {
      branch: 'run/q702', content: 'never landed\n', subject: '[Orbit] Prompt #6720 — stranded work',
    });
    seedResidue(f.db, { rowId: 702, runCommit: stranded, integratedCommit: stranded, state: 'row_recorded' });
    const txBefore = transactionRow(f.db, 702);
    const promptBefore = promptRow(f.db, 702);

    const { runner } = asyncRunner();
    const summary = await reconcileResidueIntegrationTransactions({
      db: f.db, projectRootsBySlug: { canary: f.repo }, runGit: runner,
    });

    assert.equal(summary.inspected, 1);
    assert.deepEqual(summary.reconciled, []);
    assert.equal(summary.unproven, 1);
    assert.equal(summary.reasons['not-reachable-and-no-canonical-patch-twin'], 1);

    assert.deepEqual(transactionRow(f.db, 702), txBefore, 'the parked transaction is untouched');
    assert.deepEqual(promptRow(f.db, 702), promptBefore, 'the terminal row is untouched');
  } finally { f.close(); }
});

test('a patch twin under a rewritten hash advances via patch identity, never hash identity', async () => {
  const f = fixture('patch-twin-');
  try {
    // The run commit lives on its own branch; canonical then moves, and the
    // same change lands as a cherry-pick — a DIFFERENT hash carrying the same
    // patch. Raw hash comparison must fail; patch identity must succeed.
    const runCommit = sideBranchCommit(f.repo, {
      branch: 'run/q703', content: 'twin work\n', subject: '[Orbit] Prompt #6720 — twin work',
    });
    writeFileSync(join(f.repo, 'unrelated.txt'), 'canonical moved on\n');
    git(f.repo, ['add', '--', 'unrelated.txt']);
    git(f.repo, ['commit', '-m', 'canonical moves the base']);
    git(f.repo, ['cherry-pick', runCommit]);
    const twin = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    assert.notEqual(twin, runCommit, 'the cherry-pick must carry a different hash');

    seedResidue(f.db, { rowId: 703, runCommit, integratedCommit: runCommit, state: 'pushed' });
    const promptBefore = promptRow(f.db, 703);

    const { runner } = asyncRunner();
    const summary = await reconcileResidueIntegrationTransactions({
      db: f.db, projectRootsBySlug: { canary: f.repo }, runGit: runner,
    });

    assert.deepEqual(summary.reconciled.map(item => item.queueRowId), [703]);
    assert.equal(summary.reconciled[0].check, 'patch_identity');
    assert.equal(summary.reconciled[0].provingCommit, twin);
    assert.equal(summary.reconciled[0].observedCommit, runCommit);

    const tx = transactionRow(f.db, 703);
    assert.equal(tx.state, 'complete');
    assert.equal(tx.integrated_commit_hash, twin, 'the transaction now names the commit Git actually carries');
    const evidence = outcomeEvents(tx).find(event => event.source === RESIDUE_RECONCILER_SOURCE);
    assert.equal(evidence.check, 'patch_identity');
    assert.equal(evidence.previousIntegratedCommitHash, runCommit, 'the superseded hash is preserved, never discarded');
    assert.equal(evidence.rewroteIntegratedCommitHash, true);

    assert.deepEqual(promptRow(f.db, 703), promptBefore, 'the terminal row is untouched');
  } finally { f.close(); }
});

test('a pass never exceeds its bound, and the event loop stays responsive throughout', async () => {
  const f = fixture('bounded-');
  try {
    writeFileSync(join(f.repo, 'fixture.txt'), 'landed\n');
    git(f.repo, ['add', '--', 'fixture.txt']);
    git(f.repo, ['commit', '-m', '[Orbit] Prompt #6720 — landed work']);
    const landed = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    const seeded = RESIDUE_RECONCILE_LIMIT_PER_PASS + 4;
    for (let index = 0; index < seeded; index += 1) {
      seedResidue(f.db, {
        rowId: 800 + index, runCommit: landed, integratedCommit: landed,
        updatedAt: `2026-08-2${index % 7}T00:00:00.000Z`,
      });
    }

    const { runner } = asyncRunner();
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 1);
    let summary;
    try {
      summary = await reconcileResidueIntegrationTransactions({
        db: f.db, projectRootsBySlug: { canary: f.repo }, runGit: runner,
      });
    } finally {
      clearInterval(timer);
    }

    assert.equal(summary.inspected, RESIDUE_RECONCILE_LIMIT_PER_PASS);
    assert.equal(summary.reconciled.length, RESIDUE_RECONCILE_LIMIT_PER_PASS);
    assert.ok(ticks >= 4, `the event loop stalled during the pass (ticks=${ticks})`);

    const remaining = readStoredRunIntegrationRows(f.db, 'residue-candidates', { limit: 100 });
    assert.equal(remaining.length, seeded - RESIDUE_RECONCILE_LIMIT_PER_PASS, 'the rest wait for the next pass');

    // An explicit smaller bound is honoured too.
    const bounded = await reconcileResidueIntegrationTransactions({
      db: f.db, projectRootsBySlug: { canary: f.repo }, runGit: runner, limit: 2,
    });
    assert.equal(bounded.reconciled.length, 2);
  } finally { f.close(); }
});

test('residue on a failing or non-terminal row is not a candidate at all', async () => {
  const f = fixture('non-candidate-');
  try {
    writeFileSync(join(f.repo, 'fixture.txt'), 'landed\n');
    git(f.repo, ['add', '--', 'fixture.txt']);
    git(f.repo, ['commit', '-m', '[Orbit] Prompt #6720 — landed work']);
    const landed = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    // Reachable work, but the rows are running / failed / cancelled: advancing
    // any of these would read as a success claim the reconciler cannot make.
    seedResidue(f.db, { rowId: 901, runCommit: landed, integratedCommit: landed, status: 'running', verdict: null });
    seedResidue(f.db, { rowId: 902, runCommit: landed, integratedCommit: landed, status: 'failed', verdict: 'failed' });
    seedResidue(f.db, { rowId: 903, runCommit: landed, integratedCommit: landed, status: 'cancelled', verdict: null });
    // And a genuinely non-residue state on a terminal row.
    seedResidue(f.db, { rowId: 904, runCommit: landed, integratedCommit: landed, state: 'applying' });
    const before = [901, 902, 903, 904].map(id => transactionRow(f.db, id));

    const { runner, calls } = asyncRunner();
    const summary = await reconcileResidueIntegrationTransactions({
      db: f.db, projectRootsBySlug: { canary: f.repo }, runGit: runner,
    });

    assert.equal(summary.inspected, 0, 'none of these are residue');
    assert.deepEqual(summary.reconciled, []);
    assert.equal(calls.length, 0, 'no residue means no Git at all');
    assert.deepEqual([901, 902, 903, 904].map(id => transactionRow(f.db, id)), before);
  } finally { f.close(); }
});

test('the pass is a no-op with no residue, and with an unusable project root', async () => {
  const f = fixture('noop-');
  try {
    const { runner, calls } = asyncRunner();
    const empty = await reconcileResidueIntegrationTransactions({
      db: f.db, projectRootsBySlug: { canary: f.repo }, runGit: runner,
    });
    assert.deepEqual(empty.reconciled, []);
    assert.equal(empty.inspected, 0);
    assert.equal(calls.length, 0, 'an empty working set costs zero Git calls');

    const stranded = sideBranchCommit(f.repo, {
      branch: 'run/q905', content: 'unmapped\n', subject: '[Orbit] Prompt #6720 — unmapped project',
    });
    seedResidue(f.db, { rowId: 905, project: 'unmapped', runCommit: stranded, integratedCommit: stranded });
    const before = transactionRow(f.db, 905);
    const unmapped = await reconcileResidueIntegrationTransactions({
      db: f.db, projectRootsBySlug: { canary: f.repo }, runGit: runner,
    });
    assert.deepEqual(unmapped.reconciled, []);
    assert.equal(unmapped.skipped, 1);
    assert.equal(unmapped.reasons['project-root-unavailable'], 1);
    assert.deepEqual(transactionRow(f.db, 905), before);
  } finally { f.close(); }
});

test('residue uses remote authority when local canonical is stale and dirty', async () => {
  const f = fixture('remote-authority-');
  try {
    const origin = join(f.repo, '..', 'origin.git');
    mkdirSync(origin, { recursive: true });
    git(origin, ['init', '--bare', '--initial-branch=master']);
    git(f.repo, ['remote', 'add', 'origin', origin]);
    const base = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    git(f.repo, ['push', '-u', 'origin', 'master']);
    writeFileSync(join(f.repo, 'fixture.txt'), 'published remotely\n');
    git(f.repo, ['add', '--', 'fixture.txt']);
    git(f.repo, ['commit', '-m', '[Orbit] Prompt #6763 — remote residue']);
    const published = git(f.repo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
    git(f.repo, ['push', 'origin', `${published}:refs/heads/master`]);
    git(f.repo, ['reset', '--hard', base]);
    writeFileSync(join(f.repo, 'fixture.txt'), 'user dirty state\n');
    const dirtyBefore = git(f.repo, ['status', '--porcelain=v1']).stdout;
    seedResidue(f.db, { rowId: 906, runCommit: published, integratedCommit: published, state: 'pushed' });

    const { runner } = asyncRunner();
    const summary = await reconcileResidueIntegrationTransactions({
      db: f.db,
      projectRootsBySlug: { canary: f.repo },
      policiesBySlug: { canary: { mode: 'push-upstream', remote: 'origin', branch: 'master' } },
      runGit: runner,
    });

    assert.deepEqual(summary.reconciled.map(item => item.queueRowId), [906]);
    assert.equal(summary.reconciled[0].publicationVerdict.verdict, 'shipped');
    assert.equal(summary.reconciled[0].publicationVerdict.evidence.localCanonicalOid, base);
    assert.equal(summary.reconciled[0].publicationVerdict.evidence.remoteCanonicalOid, published);
    assert.equal(summary.reconciled[0].publicationVerdict.evidence.dirtyState.dirty, true);
    assert.equal(transactionRow(f.db, 906).state, 'complete');
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), base);
    assert.equal(git(f.repo, ['status', '--porcelain=v1']).stdout, dirtyBefore);
  } finally { f.close(); }
});

test('remote-unavailable residue remains parked with retryable evidence', async () => {
  const f = fixture('remote-unavailable-');
  try {
    const stranded = sideBranchCommit(f.repo, {
      branch: 'run/q907', content: 'awaiting remote\n', subject: '[Orbit] Prompt #6763 — awaiting remote',
    });
    seedResidue(f.db, { rowId: 907, runCommit: stranded, integratedCommit: stranded, state: 'row_recorded' });
    const before = transactionRow(f.db, 907);
    const { runner } = asyncRunner();
    const summary = await reconcileResidueIntegrationTransactions({
      db: f.db,
      projectRootsBySlug: { canary: f.repo },
      policiesBySlug: { canary: { mode: 'push-upstream', remote: 'missing', branch: 'master' } },
      runGit: runner,
    });

    assert.deepEqual(summary.reconciled, []);
    assert.equal(summary.unproven, 1);
    assert.equal(summary.reasons['configured-remote-unavailable'], 1);
    assert.deepEqual(transactionRow(f.db, 907), before);
  } finally { f.close(); }
});

test('the synchronous reachability shim answers only observed facts and fails closed', () => {
  const tip = 'a'.repeat(40);
  const proven = 'b'.repeat(40);
  const other = 'c'.repeat(40);
  const shim = observedReachabilityFacts({
    canonicalRef: 'refs/heads/master', canonicalTip: tip, reachableCommits: [proven],
  });
  assert.equal(shim('/repo', ['rev-parse', '--verify', 'refs/heads/master^{commit}']).stdout, tip);
  assert.equal(shim('/repo', ['merge-base', '--is-ancestor', proven, tip]).ok, true);
  // Anything not observed is refused — the shim can never invent a proof.
  assert.equal(shim('/repo', ['merge-base', '--is-ancestor', other, tip]).ok, false);
  assert.equal(shim('/repo', ['merge-base', '--is-ancestor', proven, other]).ok, false);
  assert.equal(shim('/repo', ['rev-parse', '--verify', 'refs/heads/other^{commit}']).ok, false);
  assert.equal(shim('/repo', ['push', 'origin', 'master']).ok, false);
  assert.equal(shim('/repo', ['merge', '--abort']).ok, false);
});
