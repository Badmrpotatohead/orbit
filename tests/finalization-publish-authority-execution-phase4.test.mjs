// Phase 3 increment 2 (single-publication-authority-stabilization-spec-v2):
// the natural canary (BLC #1243) and the performance-authority receipts have
// both landed (context/pipeline-program-record.md §2), so Phase 4 is no
// longer frozen. This suite exercises the REAL defaultAuthorityPublish in
// src/finalization-publish.js: claim -> authorize -> workspace-exclusive
// remote-head-CAS push (reusing src/auto-push-divergence-recovery.js's
// proven machinery) -> durable receipt set -> lease release. It also
// exercises the honest, non-hardcoded derivation of authorityWorkspaceEligible
// from the #6600 publication workspace contract's own durable evidence
// (src/publication-workspace.js).

import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

// The shared db must satisfy BOTH the writer-gate store's usage AND
// src/product-publication-authority.js's ProductPublicationAuthorityStore,
// which uses the better-sqlite3 `.transaction()` API (node:sqlite's
// DatabaseSync does not implement it) — see tests/product-publication-authority-6671.test.mjs,
// which uses the same import for the same reason. Run this file through
// scripts/run-electron-node-test.mjs, which rebuilds better-sqlite3 for the
// active runtime's ABI.
import DatabaseSync from 'better-sqlite3';
import { publishAttributedFinalizationCommit } from '../src/finalization-publish.js';
import { ProductPublicationAuthorityStore } from '../src/product-publication-authority.js';
import { PublicationWorkspaceStore } from '../src/publication-workspace.js';
import {
  configurePublicationWriterGateRuntime,
  LANE_MODES,
  publicationWriterGateRuntime,
  resetPublicationWriterGateRuntimeForTests,
} from '../src/publication-writer-gate.js';

const SOURCE = 'a'.repeat(40);
const REMOTE_HEAD = 'b'.repeat(40);
const STALE_HEAD = 'c'.repeat(40);
const LOCAL_TIP = 'd'.repeat(40);

function repositoryIdentityFor(seed) {
  return `git-common-dir:${seed.repeat(64).slice(0, 64)}`;
}

function stubIdentityResolver(repositoryIdentity, gitCommonDir) {
  return () => ({
    ok: true,
    status: 'resolved',
    repositoryIdentity,
    gitCommonDir,
    comparisonKey: gitCommonDir.toLowerCase(),
  });
}

function harness() {
  const calls = [];
  const persisted = [];
  const logs = [];
  return {
    calls,
    persisted,
    logs,
    publishCommit: async options => {
      calls.push(options);
      return { state: 'SHIPPED', push: { attempted: true, exitCode: 0, category: null, remote: 'origin', branch: 'master' } };
    },
    persistPushResult: (rowId, push) => persisted.push({ rowId, push }),
    log: message => logs.push(message),
  };
}

/** A scripted git implementation covering exactly the plumbing commands
 * src/auto-push-divergence-recovery.js's recoverNonFastForwardPush issues
 * for a `publishTip`-supplied, non-diverged (ahead=1, behind=0) publication.
 * `remoteHead` is mutable so a successful push can be observed to move it. */
function makeScriptedGit({ remoteHead, failPush = false } = {}) {
  const commands = [];
  let head = remoteHead;
  let pushed = false;
  const runGit = async args => {
    commands.push(args);
    const cmd = args[0];
    const last = args.at(-1);
    if (cmd === 'remote') return { status: 0, stdout: 'https://example.invalid/repo.git\n' };
    if (cmd === 'rev-parse' && last === 'refs/heads/master') return { status: 0, stdout: `${LOCAL_TIP}\n` };
    if (cmd === 'rev-parse' && last === `${SOURCE}^{commit}`) return { status: 0, stdout: `${SOURCE}\n` };
    if (cmd === 'fetch') return { status: 0, stdout: '' };
    if (cmd === 'rev-parse' && last === 'origin/master') return { status: 0, stdout: `${head}\n` };
    if (cmd === 'rev-list') return { status: 0, stdout: '1\t0\n' };
    if (cmd === 'cat-file' || cmd === 'merge-base') return { status: 0, stdout: '' };
    if (cmd === 'ls-remote') return { status: 0, stdout: `${head}\trefs/heads/master\n` };
    if (cmd === 'push') {
      pushed = true;
      if (failPush) return { status: 1, stdout: '', stderr: 'non-fast-forward' };
      head = SOURCE;
      return { status: 0, stdout: '' };
    }
    return { status: 0, stdout: '' };
  };
  return { runGit: (gitArgs, _options = {}) => runGit(gitArgs), commands, wasPushed: () => pushed };
}

function admitWorkspace(db, { repositoryIdentity, worktreePath, generation }) {
  const store = new PublicationWorkspaceStore(db);
  return store.createGeneration({
    inspection: {
      repositoryIdentity,
      workspacePath: worktreePath,
      gitDir: `${worktreePath}/.git`,
      actualCommonDir: `${worktreePath}/.git`,
      expectedBase: LOCAL_TIP,
      eligible: true,
    },
    owner: { pid: 1234, processStartedAt: 'test-start', leaseId: 'lease-1', leaseExpiresAt: '2999-01-01T00:00:00.000Z' },
    creationSource: 'test-fixture',
    generation,
  });
}

function setupAuthorityLane({ db, seed, worktreePath, authorityGeneration = 9, workspaceGeneration = 2 }) {
  const REPOSITORY = repositoryIdentityFor(seed);
  const GIT_COMMON_DIR = `${worktreePath}/.git`;
  configurePublicationWriterGateRuntime({
    db,
    projects: { fixture: { path: worktreePath } },
    identityResolver: stubIdentityResolver(REPOSITORY, GIT_COMMON_DIR),
  });
  const runtime = publicationWriterGateRuntime();
  const legacyLane = runtime.store.latestLane(REPOSITORY);
  const cutover = runtime.store.transitionLaneMode({
    repositoryIdentity: REPOSITORY,
    gitCommonDir: GIT_COMMON_DIR,
    expectedGeneration: legacyLane.generation,
    nextMode: LANE_MODES.AUTHORITY,
    authorityGeneration,
    workspaceGeneration,
    createdBy: 'test-phase4-authority-cutover',
  });
  assert.equal(cutover.ok, true, JSON.stringify(cutover));
  return { REPOSITORY, GIT_COMMON_DIR, runtime };
}

afterEach(() => {
  resetPublicationWriterGateRuntimeForTests();
});

test('AUTHORITY lane + eligible workspace + injected git: claim -> authorize -> CAS push -> receipts, row ships ok:true', async () => {
  const db = new DatabaseSync(':memory:');
  const worktreePath = 'C:/repo-authority-ship';
  const { REPOSITORY } = setupAuthorityLane({ db, seed: '5', worktreePath, authorityGeneration: 9, workspaceGeneration: 2 });
  admitWorkspace(db, { repositoryIdentity: REPOSITORY, worktreePath, generation: 2 });

  const scripted = makeScriptedGit({ remoteHead: REMOTE_HEAD });
  const h = harness();
  const result = await publishAttributedFinalizationCommit({
    rowId: 91001,
    slug: 'fixture',
    attributedCommit: SOURCE,
    commitOrigin: 'agent',
    worktreePath,
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    publicationTurnHeld: true,
    shadowRow: { prompt_number: 4300, owner_session_id: 'owner-5' },
    runGit: scripted.runGit,
    ...h,
  });

  assert.equal(h.calls.length, 0, 'legacy writer must never be invoked for an authority-mode lane');
  assert.equal(scripted.wasPushed(), true, 'the real push must have been attempted');
  assert.equal(result.published, true);
  assert.equal(result.decision, 'attempted');
  assert.equal(h.persisted.length, 1);
  assert.equal(h.persisted[0].push.category, 'product-publication-authority-shipped');
  assert.match(h.persisted[0].push.reason, /shipped/);

  // Ordering proof: fetch (observe) strictly precedes the push, and the
  // remote-head is read again immediately before push (CAS) and once more
  // after push (exact reachability).
  const order = scripted.commands.map(args => args[0]);
  const fetchIndex = order.indexOf('fetch');
  const pushIndex = order.indexOf('push');
  assert.ok(fetchIndex >= 0 && pushIndex > fetchIndex, 'fetch must happen before push');
  assert.ok(order.filter(cmd => cmd === 'ls-remote').length >= 2, 'remote head must be read both before and after push');

  // Durable receipt trail: an operator can independently verify the ship
  // from the append-only tables alone.
  const authorityStore = new ProductPublicationAuthorityStore(db);
  const receiptRows = db.prepare('SELECT receipt_kind FROM product_publication_receipts').all();
  assert.equal(receiptRows.length, 3);
  assert.deepEqual(new Set(receiptRows.map(row => row.receipt_kind)), new Set(['publication', 'completion', 'terminal_settlement']));
  const leaseEvents = db.prepare('SELECT state FROM product_publication_lease_events').all().map(row => row.state);
  assert.deepEqual(leaseEvents, ['CLAIMED', 'RELEASED'], 'lease must be released after a shipped publication (slot empty, like BLC #1243)');
  assert.equal(authorityStore.activeLease(REPOSITORY), null, 'the lease slot must be empty after a successful ship');
  db.close();
});

test('CAS mismatch (remote head moved between observe and push) fails closed with an honest error and does not retry-loop', async () => {
  const db = new DatabaseSync(':memory:');
  const worktreePath = 'C:/repo-authority-cas-mismatch';
  const { REPOSITORY } = setupAuthorityLane({ db, seed: '6', worktreePath, authorityGeneration: 4, workspaceGeneration: 1 });
  admitWorkspace(db, { repositoryIdentity: REPOSITORY, worktreePath, generation: 1 });

  // rev-parse origin/master (the fetch-established expectation) reports
  // REMOTE_HEAD, but every ls-remote probe (the CAS read immediately before
  // push) reports STALE_HEAD: another publisher moved the target in between.
  const commands = [];
  const runGit = async args => {
    commands.push(args);
    const cmd = args[0];
    const last = args.at(-1);
    if (cmd === 'remote') return { status: 0, stdout: 'https://example.invalid/repo.git\n' };
    if (cmd === 'rev-parse' && last === 'refs/heads/master') return { status: 0, stdout: `${LOCAL_TIP}\n` };
    if (cmd === 'rev-parse' && last === `${SOURCE}^{commit}`) return { status: 0, stdout: `${SOURCE}\n` };
    if (cmd === 'fetch') return { status: 0, stdout: '' };
    if (cmd === 'rev-parse' && last === 'origin/master') return { status: 0, stdout: `${REMOTE_HEAD}\n` };
    if (cmd === 'rev-list') return { status: 0, stdout: '1\t0\n' };
    if (cmd === 'cat-file' || cmd === 'merge-base') return { status: 0, stdout: '' };
    if (cmd === 'ls-remote') return { status: 0, stdout: `${STALE_HEAD}\trefs/heads/master\n` };
    if (cmd === 'push') { assert.fail('a stale-remote-head CAS mismatch must never reach push'); }
    return { status: 0, stdout: '' };
  };

  const h = harness();
  const result = await publishAttributedFinalizationCommit({
    rowId: 91002,
    slug: 'fixture',
    attributedCommit: SOURCE,
    commitOrigin: 'agent',
    worktreePath,
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    publicationTurnHeld: true,
    shadowRow: { prompt_number: 4301, owner_session_id: 'owner-6' },
    runGit: (args, _options = {}) => runGit(args),
    ...h,
  });

  assert.equal(h.calls.length, 0, 'legacy writer must never be invoked for an authority-mode lane');
  assert.equal(result.published, false);
  assert.equal(result.decision, 'failed');
  assert.equal(h.persisted.length, 1);
  assert.equal(h.persisted[0].push.category, 'product-publication-authority-failed-closed');
  assert.match(h.persisted[0].push.reason, /product-publication-authority/);
  assert.match(h.persisted[0].push.reason, /failed closed/);
  assert.match(h.persisted[0].push.reason, /stale-remote-head/);
  assert.equal(commands.filter(args => args[0] === 'fetch').length, 1, 'a stale-remote-head CAS mismatch must not retry-loop');
  assert.equal(commands.some(args => args[0] === 'push'), false);

  const receiptRows = db.prepare('SELECT * FROM product_publication_receipts').all();
  assert.equal(receiptRows.length, 0, 'no receipt set is recorded for a failed-closed publication');
  // Derive-don't-store: the lease stays CLAIMED (not released) so the
  // dangling-attempt state is observable from the append-only ledger alone.
  const leaseEvents = db.prepare('SELECT state FROM product_publication_lease_events').all().map(row => row.state);
  assert.deepEqual(leaseEvents, ['CLAIMED']);
  db.close();
});

test('workspace ineligible (no #6600 admission evidence recorded): authority publication is refused before any git mutation', async () => {
  const db = new DatabaseSync(':memory:');
  const worktreePath = 'C:/repo-authority-ineligible';
  setupAuthorityLane({ db, seed: '7', worktreePath, authorityGeneration: 3, workspaceGeneration: 5 });
  // Deliberately do NOT call admitWorkspace(): no publication_workspace_generations
  // row exists for this repository, so the derivation must fail closed.

  const scripted = makeScriptedGit({ remoteHead: REMOTE_HEAD });
  const h = harness();
  const result = await publishAttributedFinalizationCommit({
    rowId: 91003,
    slug: 'fixture',
    attributedCommit: SOURCE,
    commitOrigin: 'agent',
    worktreePath,
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    publicationTurnHeld: true,
    shadowRow: { prompt_number: 4302, owner_session_id: 'owner-7' },
    // authorityWorkspaceEligible intentionally omitted: this exercises the
    // real, non-hardcoded derivation instead of a test override.
    runGit: scripted.runGit,
    ...h,
  });

  assert.equal(h.calls.length, 0, 'legacy writer must never be invoked for an authority-mode lane');
  assert.equal(scripted.commands.length, 0, 'no git mutation may occur before the workspace-eligibility gate');
  assert.equal(scripted.wasPushed(), false);
  assert.equal(result.published, false);
  assert.equal(result.decision, 'blocked');
  assert.equal(h.persisted.length, 1);
  assert.equal(h.persisted[0].push.category, 'product-publication-authority-permit-refused');
  assert.match(h.persisted[0].push.reason, /workspace_ineligible/);
  assert.match(h.persisted[0].push.reason, /workspace-eligibility=false/);
  assert.match(h.persisted[0].push.reason, /no-publication-workspace-generation-recorded/);
  db.close();
});

test('explicit authorityWorkspaceEligible:true still overrides the derivation (back-compat with increment-1 tests)', async () => {
  const db = new DatabaseSync(':memory:');
  const worktreePath = 'C:/repo-authority-explicit-eligible';
  setupAuthorityLane({ db, seed: '8', worktreePath, authorityGeneration: 6, workspaceGeneration: 4 });
  // No admitWorkspace() call: proves the explicit override bypasses derivation.

  const scripted = makeScriptedGit({ remoteHead: REMOTE_HEAD });
  const h = harness();
  const result = await publishAttributedFinalizationCommit({
    rowId: 91004,
    slug: 'fixture',
    attributedCommit: SOURCE,
    commitOrigin: 'agent',
    worktreePath,
    projectConfig: { gitPublish: { mode: 'push-upstream' } },
    publicationTurnHeld: true,
    authorityWorkspaceEligible: true,
    shadowRow: { prompt_number: 4303, owner_session_id: 'owner-8' },
    runGit: scripted.runGit,
    ...h,
  });

  assert.equal(result.published, true);
  assert.equal(scripted.wasPushed(), true);
  db.close();
});
