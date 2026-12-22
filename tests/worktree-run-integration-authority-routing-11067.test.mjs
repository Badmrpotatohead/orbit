// Phase 3 cutover increment 3 (single-publication-authority-stabilization-
// spec-v2, q11067 live failure): the LOCAL-canonical integration writer
// (src/worktree-run-integration.js, via src/canonical-ref-publisher.js
// publishCanonicalCommit) previously always requested the legacy writer-gate
// permit. An AUTHORITY-mode lane always refuses the legacy writer
// ("legacy writer disabled for authority lane" -> PROPOSAL_ONLY), so an
// authority lane's integration step was permanently refused
// (PUBLICATION_WRITER_GATE_REFUSED / WORK_NOT_INTEGRATED) even though the
// FINAL publish/push step already had an authority route (increments 1-2).
//
// This suite proves the fix at the exact call site q11067 hit
// (worktree-run-integration:qNNN:exact) and its remoteless-repo continuation
// into src/finalization-publish.js's defaultAuthorityPublish.
//
// Uses better-sqlite3 (not node:sqlite's DatabaseSync) because test 3 also
// exercises the REAL ProductPublicationAuthorityStore, which uses the
// better-sqlite3 `.transaction()` API -- see
// tests/finalization-publish-authority-execution-phase4.test.mjs for the
// same requirement. Run via scripts/run-electron-node-test.mjs, which
// rebuilds better-sqlite3 for the active runtime's ABI.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import DatabaseSync from 'better-sqlite3';

import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  transitionRunLifecycle,
  clearRunOwnerProcess,
} from '../src/worktree-run-isolation.js';
import { integrateRunCommitTransaction } from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { publishAttributedFinalizationCommit } from '../src/finalization-publish.js';
import { ProductPublicationAuthorityStore } from '../src/product-publication-authority.js';
import { PublicationWorkspaceStore } from '../src/publication-workspace.js';
import {
  configurePublicationWriterGateRuntime,
  LANE_MODES,
  WRITER_GATE_RESULTS,
  publicationWriterGateRuntime,
  resetPublicationWriterGateRuntimeForTests,
  waitForPublicationWriterGateHydration,
} from '../src/publication-writer-gate.js';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'orbit-authority-integration-'));
const PREVIOUS_DISABLE_GIT_HOOKS = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
after(() => {
  if (PREVIOUS_DISABLE_GIT_HOOKS == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = PREVIOUS_DISABLE_GIT_HOOKS;
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

function git(cwd, args, { allowFailure = false } = {}) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  delete childEnv.GIT_INDEX_FILE;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  if (!allowFailure) {
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.error?.message || result.stderr || result.stdout || `exit ${result.status}`}`);
  }
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

/** Minimal async runGit adapter matching the (args, options) shape both
 * src/finalization-publish.js and src/auto-push-divergence-recovery.js call. */
function asyncGit(defaultCwd) {
  return async (args, options = {}) => {
    const result = git(options.cwd || defaultCwd, args, { allowFailure: true });
    return { ...result, ok: result.status === 0 };
  };
}

function fixture(prefix = 'fixture-') {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'fixture.txt'), 'base\n');
  git(repo, ['add', '--', 'fixture.txt']);
  git(repo, ['commit', '-m', 'base']);
  const db = new DatabaseSync(join(root, 'queue.sqlite'));
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT,
    launch_state TEXT, commit_verified_hash TEXT, commit_verified_at TEXT,
    reported_commit_hash TEXT, terminal_reason TEXT, sandbox_session_id INTEGER,
    cwd_override TEXT, coordinator_id INTEGER
  )`);
  return {
    repo,
    db,
    close() {
      try { db.close(); } catch {}
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function startRun({ db, repo, rowId, content, subject }) {
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'canary', 'running', '{}')").run(rowId);
  const baseline = git(repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
  const hook = makeIsolationClaimHook({
    slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
  });
  hook(db, rowId);
  const ownership = getRunLifecycle(db, rowId).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  writeFileSync(join(ownership.worktreePath, 'fixture.txt'), content);
  git(ownership.worktreePath, ['add', '--', 'fixture.txt']);
  git(ownership.worktreePath, ['commit', '-m', subject]);
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).stdout.toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?').run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
  return { ownership, baseline, runCommit };
}

async function setupAuthorityLane({ db, project = 'canary', repo, authorityGeneration = 9, workspaceGeneration = 2 }) {
  configurePublicationWriterGateRuntime({ db, projects: { [project]: { path: repo } } });
  await waitForPublicationWriterGateHydration();
  const runtime = publicationWriterGateRuntime();
  const repositoryIdentity = [...runtime.configuredRepositoryIdentities][0];
  const legacyLane = runtime.store.latestLane(repositoryIdentity);
  assert.equal(legacyLane.mode, LANE_MODES.LEGACY, 'a freshly configured project must default to a legacy lane');
  const cutover = runtime.store.transitionLaneMode({
    repositoryIdentity,
    gitCommonDir: legacyLane.gitCommonDir,
    expectedGeneration: legacyLane.generation,
    nextMode: LANE_MODES.AUTHORITY,
    authorityGeneration,
    workspaceGeneration,
    createdBy: 'test-q11067-authority-cutover',
  });
  assert.equal(cutover.ok, true, JSON.stringify(cutover));
  return { runtime, repositoryIdentity };
}

function admitWorkspace(db, { repositoryIdentity, worktreePath, generation }) {
  const store = new PublicationWorkspaceStore(db);
  return store.createGeneration({
    inspection: {
      repositoryIdentity,
      workspacePath: worktreePath,
      gitDir: `${worktreePath}/.git`,
      actualCommonDir: `${worktreePath}/.git`,
      expectedBase: worktreePath,
      eligible: true,
    },
    owner: { pid: 4321, processStartedAt: 'test-start', leaseId: 'lease-11067', leaseExpiresAt: '2999-01-01T00:00:00.000Z' },
    creationSource: 'test-fixture-q11067',
    generation,
  });
}

test.afterEach(() => {
  resetPublicationWriterGateRuntimeForTests();
});

test('AUTHORITY lane: local-canonical integration (exact/fast-forward path) is authority-routed instead of refused (q11067)', async () => {
  const f = fixture();
  try {
    const { runtime, repositoryIdentity } = await setupAuthorityLane({ db: f.db, repo: f.repo, authorityGeneration: 9, workspaceGeneration: 2 });
    const { ownership, runCommit } = startRun({ db: f.db, repo: f.repo, rowId: 11067, content: 'authority-exact\n', subject: 'authority exact integration' });
    admitWorkspace(f.db, { repositoryIdentity, worktreePath: ownership.worktreePath, generation: 2 });

    const result = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 11067 });

    assert.equal(result.state, 'integrated', `integration must succeed under the authority route, got: ${JSON.stringify(result)}`);
    const canonicalTip = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    assert.equal(canonicalTip, runCommit, 'canonical master must have advanced to the integrated commit');

    const snapshot = runtime.store.snapshot();
    const authorityPermit = snapshot.permits.find(permit => permit.writerSite === 'canonical-ref-publisher:publishCanonicalCommit'
      && permit.result === WRITER_GATE_RESULTS.AUTHORITY_PERMIT);
    assert.ok(authorityPermit, 'an AUTHORITY_PERMIT must have been issued for the exact-path integration writer site');
    assert.equal(snapshot.permits.some(permit => permit.result === WRITER_GATE_RESULTS.LEGACY_PERMIT
      && permit.writerSite === 'canonical-ref-publisher:publishCanonicalCommit'), false,
      'the legacy writer must never have been PERMITTED for this authority-lane mutation');

    const legacyRefusal = snapshot.diagnostics.find(diag => diag.result === WRITER_GATE_RESULTS.PROPOSAL_ONLY
      && diag.repositoryIdentity === repositoryIdentity);
    assert.ok(legacyRefusal, 'the initial legacy-writer attempt must have been refused as PROPOSAL_ONLY before the authority retry (proves rerouting, not a first-try authority request)');

    const completion = snapshot.completions.find(entry => entry.detail.outcome === 'authority-canonical-publication-complete');
    assert.ok(completion, 'the authority-routed mutation must be recorded as completed via completePublicationMutation, distinctly labeled as authority-routed');
  } finally {
    f.close();
  }
});

test('LEGACY lane: local-canonical integration stays byte-identical -- legacy permit issued, authority never reached', async () => {
  const f = fixture();
  try {
    configurePublicationWriterGateRuntime({ db: f.db, projects: { canary: { path: f.repo } } });
    await waitForPublicationWriterGateHydration();
    const runtime = publicationWriterGateRuntime();
    const repositoryIdentity = [...runtime.configuredRepositoryIdentities][0];
    assert.equal(runtime.store.latestLane(repositoryIdentity).mode, LANE_MODES.LEGACY);

    const { runCommit } = startRun({ db: f.db, repo: f.repo, rowId: 11068, content: 'legacy-exact\n', subject: 'legacy exact integration' });
    const result = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 11068 });

    assert.equal(result.state, 'integrated');
    const canonicalTip = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    assert.equal(canonicalTip, runCommit);

    const snapshot = runtime.store.snapshot();
    assert.ok(snapshot.permits.some(permit => permit.writerSite === 'canonical-ref-publisher:publishCanonicalCommit'
      && permit.result === WRITER_GATE_RESULTS.LEGACY_PERMIT), 'a LEGACY_PERMIT must have been issued for the legacy lane');
    assert.equal(snapshot.permits.some(permit => permit.result === WRITER_GATE_RESULTS.AUTHORITY_PERMIT), false,
      'product-publication-authority routing must never be reached for a legacy-mode lane');
    assert.equal(snapshot.diagnostics.some(diag => diag.result === WRITER_GATE_RESULTS.PROPOSAL_ONLY), false,
      'a legacy lane must never see a PROPOSAL_ONLY refusal at all');
  } finally {
    f.close();
  }
});

test('AUTHORITY lane + remoteless repo: integration then defaultAuthorityPublish ships without any fetch/push attempt', async () => {
  const f = fixture();
  try {
    const { runtime, repositoryIdentity } = await setupAuthorityLane({ db: f.db, repo: f.repo, authorityGeneration: 4, workspaceGeneration: 1 });
    const { ownership, runCommit } = startRun({ db: f.db, repo: f.repo, rowId: 11069, content: 'authority-remoteless\n', subject: 'authority remoteless integration' });
    admitWorkspace(f.db, { repositoryIdentity, worktreePath: ownership.worktreePath, generation: 1 });

    // Part 1: local-canonical integration must succeed under the authority route.
    const integration = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 11069 });
    assert.equal(integration.state, 'integrated', JSON.stringify(integration));

    // f.repo has no git remote configured at all (fixture() never adds one) --
    // this is the canary-a shape from the live q11067 evidence.
    const remoteCheck = git(f.repo, ['remote'], { allowFailure: true });
    assert.equal(remoteCheck.stdout, '', 'fixture repo must have no configured remote');

    const gitCalls = [];
    const runGit = async (args, options = {}) => {
      gitCalls.push(args);
      if (args[0] === 'fetch' || args[0] === 'push') {
        assert.fail(`a remoteless authority publication must never attempt git ${args[0]}`);
      }
      const result = git(options.cwd || ownership.worktreePath, args, { allowFailure: true });
      return { ...result, ok: result.status === 0 };
    };

    const persisted = [];
    const result = await publishAttributedFinalizationCommit({
      rowId: 11069,
      slug: 'canary',
      attributedCommit: runCommit,
      commitOrigin: 'agent',
      worktreePath: ownership.worktreePath,
      projectConfig: { gitPublish: { mode: 'push-upstream' } },
      publicationTurnHeld: true,
      shadowRow: { prompt_number: 11069, owner_session_id: 'owner-11069' },
      runGit,
      publishCommit: async () => { assert.fail('the legacy writer must never be invoked for an authority-mode lane'); },
      persistPushResult: (rowId, push) => persisted.push({ rowId, push }),
      log: () => {},
    });

    assert.equal(result.published, true, JSON.stringify(result));
    assert.equal(result.decision, 'attempted');
    assert.equal(gitCalls.some(args => args[0] === 'fetch' || args[0] === 'push'), false, 'no fetch/push git call may occur for a remoteless repo');
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].push.category, 'product-publication-authority-shipped');

    const authorityStore = new ProductPublicationAuthorityStore(f.db);
    const receiptRows = f.db.prepare('SELECT receipt_kind, receipt_json FROM product_publication_receipts').all();
    assert.equal(receiptRows.length, 3);
    const publicationReceipt = JSON.parse(receiptRows.find(row => row.receipt_kind === 'publication').receipt_json);
    assert.equal(publicationReceipt.evidence.remoteHeadCas.remote, 'none', 'the receipt must honestly record remote: none rather than fabricate a CAS push');
    assert.equal(publicationReceipt.evidence.integratedReachability.remote, 'none');
    assert.equal(publicationReceipt.evidence.integratedReachability.localOnly, true);
    assert.equal(authorityStore.activeLease(repositoryIdentity), null, 'the lease must be released after a shipped remoteless publication');
  } finally {
    f.close();
  }
});
