import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import Database from 'better-sqlite3';

import {
  evaluateWindowsCwdObservation,
  observeWindowsProcessCwds,
  WINDOWS_CWD_DECISIONS,
} from '../src/windows-publication-cwd-observer.js';
import {
  executeCanonicalRefOwnershipMigration,
  planCanonicalRefOwnershipMigration,
} from '../src/publication-canonical-migration.js';
import {
  activateCanaryKillSwitch,
  buildPhase3BCanaryReadiness,
  cutOverQualifiedLane,
  PublicationAuthorityIntentStore,
} from '../src/publication-authority-canary.js';
import {
  PublicationReceiptAuthorityStore,
  validatePreparationAgainstUpstream,
} from '../src/publication-authority-receipts.js';
import {
  LANE_MODES,
  PublicationWriterGateStore,
  WRITER_GATE_RESULTS,
} from '../src/publication-writer-gate.js';

const execFileAsync = promisify(execFile);
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);
const REPOSITORY = `git-common-dir:${'1'.repeat(64)}`;

const nativeSnapshot = overrides => ({
  method: 'windows-native-peb-current-directory-v1',
  architecture: 'x64',
  enumerationComplete: true,
  stableEnumeration: true,
  registryEnumerationComplete: true,
  processes: [
    { pid: 101, startedAt: '2026-01-01T00:00:00.000Z', cwd: 'C:/outside', status: 'observed' },
  ],
  inaccessibleProcesses: [],
  processRaces: [],
  ...overrides,
});

test('Windows CWD evidence is machine-wide, PID-reuse-safe, and never inferred from command text', async () => {
  const workspace = 'C:/repo/.worktrees/integration';
  const outside = evaluateWindowsCwdObservation({
    platform: 'win32', workspacePath: workspace, snapshot: nativeSnapshot(),
    registeredProcesses: [{ pid: 101, startedAt: '2026-01-01T00:00:00.000Z', kind: 'terminal' }],
  });
  assert.equal(outside.complete, true);
  assert.equal(outside.decision, WINDOWS_CWD_DECISIONS.EXCLUDED);

  const inside = evaluateWindowsCwdObservation({
    platform: 'win32', workspacePath: workspace,
    snapshot: nativeSnapshot({ processes: [{ pid: 102, startedAt: '2026-01-01T00:00:01.000Z', cwd: `${workspace}/src`, status: 'observed' }] }),
  });
  assert.equal(inside.complete, true);
  assert.equal(inside.decision, WINDOWS_CWD_DECISIONS.OCCUPIED);
  assert.deepEqual(inside.rootedProcesses.map(row => row.pid), [102]);

  const reused = evaluateWindowsCwdObservation({
    platform: 'win32', workspacePath: workspace, snapshot: nativeSnapshot(),
    registeredProcesses: [{ pid: 101, startedAt: '2025-12-31T23:59:59.000Z', kind: 'agent' }],
  });
  assert.equal(reused.complete, false);
  assert.ok(reused.blockers.some(item => item.code === 'registered-process-identity-reused'));

  const commandTextOnly = evaluateWindowsCwdObservation({
    platform: 'win32', workspacePath: workspace,
    snapshot: nativeSnapshot({ processes: [{ pid: 103, startedAt: '2026-01-01T00:00:02.000Z', cwd: null, commandLine: `node ${workspace}/tool.js`, status: 'cwd_unreadable' }] }),
  });
  assert.equal(commandTextOnly.complete, false);
  assert.equal(commandTextOnly.rootedProcesses.length, 0);

  for (const snapshot of [
    nativeSnapshot({ inaccessibleProcesses: [{ pid: 4, reason: 'access_denied' }] }),
    nativeSnapshot({ enumerationComplete: false }),
    nativeSnapshot({ stableEnumeration: false, processRaces: [{ pid: 104, reason: 'started_during_observation' }] }),
    nativeSnapshot({ architecture: 'arm64' }),
  ]) {
    const evidence = evaluateWindowsCwdObservation({ platform: 'win32', workspacePath: workspace, snapshot });
    assert.equal(evidence.complete, false);
    assert.equal(evidence.decision, WINDOWS_CWD_DECISIONS.INCOMPLETE);
  }

  const failure = await observeWindowsProcessCwds({
    platform: 'win32', workspacePath: workspace,
    enumerateProcesses: async () => { throw new Error('observer exploded'); },
  });
  assert.equal(failure.complete, false);
  assert.ok(failure.blockers.some(item => item.code === 'observer-failure'));

  const nonWindows = await observeWindowsProcessCwds({ platform: 'linux', workspacePath: workspace });
  assert.equal(nonWindows.complete, false);
  assert.ok(nonWindows.blockers.some(item => item.code === 'non-windows-contract-required'));
});

async function git(cwd, ...args) {
  return execFileAsync('git', args, { cwd, windowsHide: true });
}

async function createMigrationFixture() {
  const root = await mkdtemp(join(tmpdir(), 'orbit-phase3b-migration-'));
  await git(root, 'init', '-b', 'master');
  await git(root, 'config', 'user.email', 'phase3b@example.invalid');
  await git(root, 'config', 'user.name', 'Phase 3B');
  await writeFile(join(root, '.gitignore'), 'ignored.txt\n');
  await writeFile(join(root, 'tracked.txt'), 'base\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'base');
  return root;
}

test('canonical ownership migration preserves dirty, staged, untracked, ignored bytes and is restart-safe', async t => {
  const root = await createMigrationFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'tracked.txt'), 'unstaged\n');
  await writeFile(join(root, 'staged.txt'), 'staged\n');
  await git(root, 'add', 'staged.txt');
  await writeFile(join(root, 'untracked.txt'), 'untracked\n');
  await writeFile(join(root, 'ignored.txt'), 'ignored\n');
  const before = await Promise.all(['tracked.txt', 'staged.txt', 'untracked.txt', 'ignored.txt'].map(name => readFile(join(root, name), 'utf8')));
  const processEvidence = evaluateWindowsCwdObservation({
    platform: 'win32', workspacePath: root, snapshot: nativeSnapshot(),
  });
  const plan = await planCanonicalRefOwnershipMigration({
    repositoryRoot: root,
    canonicalRef: 'refs/heads/master',
    workspaceBranch: 'refs/heads/workspace/phase3b-human',
    processEvidence,
  });
  assert.equal(plan.eligible, true);
  assert.equal(plan.readOnly, true);
  const migrated = await executeCanonicalRefOwnershipMigration({ plan });
  assert.equal(migrated.ok, true);
  assert.equal(migrated.preservationVerified, true);
  assert.equal((await git(root, 'symbolic-ref', 'HEAD')).stdout.trim(), 'refs/heads/workspace/phase3b-human');
  assert.deepEqual(await Promise.all(['tracked.txt', 'staged.txt', 'untracked.txt', 'ignored.txt'].map(name => readFile(join(root, name), 'utf8'))), before);
  const replay = await executeCanonicalRefOwnershipMigration({ plan });
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.canonicalRefCheckedOut, false);
});

test('canonical migration refuses unsafe process, moved branch, linked duplicate, and interrupted contradictions', async t => {
  const root = await createMigrationFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const blockedEvidence = evaluateWindowsCwdObservation({
    platform: 'win32', workspacePath: root,
    snapshot: nativeSnapshot({ processes: [{ pid: 105, startedAt: '2026-01-01T00:00:03.000Z', cwd: root, status: 'observed' }] }),
  });
  const processOwned = await planCanonicalRefOwnershipMigration({
    repositoryRoot: root, canonicalRef: 'refs/heads/master', workspaceBranch: 'refs/heads/workspace/blocked', processEvidence: blockedEvidence,
  });
  assert.equal(processOwned.eligible, false);
  assert.ok(processOwned.blockers.some(item => item.code === 'canonical-checkout-process-owned'));

  const completeEvidence = evaluateWindowsCwdObservation({ platform: 'win32', workspacePath: root, snapshot: nativeSnapshot() });
  const moved = await planCanonicalRefOwnershipMigration({
    repositoryRoot: root, canonicalRef: 'refs/heads/not-master', workspaceBranch: 'refs/heads/workspace/moved', processEvidence: completeEvidence,
  });
  assert.equal(moved.eligible, false);

  const linked = join(root, 'linked');
  await mkdir(linked);
  await rm(linked, { recursive: true, force: true });
  await git(root, 'worktree', 'add', '-b', 'other', linked);
  t.after(() => git(root, 'worktree', 'remove', '--force', linked).catch(() => {}));
  const linkedPlan = await planCanonicalRefOwnershipMigration({
    repositoryRoot: root, canonicalRef: 'refs/heads/master', workspaceBranch: 'refs/heads/workspace/linked', processEvidence: completeEvidence,
  });
  assert.equal(linkedPlan.worktreeEnumerationComplete, true);
  assert.equal(linkedPlan.eligible, true);

  await writeFile(join(linked, 'linked-only.txt'), 'different commit\n');
  await git(linked, 'add', 'linked-only.txt');
  await git(linked, 'commit', '-m', 'different branch tip');
  const otherHead = (await git(linked, 'rev-parse', 'HEAD')).stdout.trim();
  await git(root, 'update-ref', 'refs/heads/workspace/contradiction', otherHead);
  const contradiction = await planCanonicalRefOwnershipMigration({
    repositoryRoot: root, canonicalRef: 'refs/heads/master', workspaceBranch: 'refs/heads/workspace/contradiction', processEvidence: completeEvidence,
  });
  assert.equal(contradiction.eligible, false);
  assert.ok(contradiction.blockers.some(item => item.code === 'workspace-branch-identity-contradiction'));
});

function eligibleLane(overrides = {}) {
  const worktreePath = 'C:/repo/.orbit/integration';
  const integratedCommit = C;
  return {
    repositoryIdentity: REPOSITORY,
    gitCommonDir: 'C:/repo/.git',
    aliases: ['candidate'],
    orbitExcluded: false,
    workspaceGeneration: 3,
    authorityGeneration: 7,
    targetRemote: 'origin',
    targetRef: 'refs/heads/master',
    windowsCwdEvidence: {
      platformContract: 'windows-native-peb-current-directory-v1',
      complete: true,
      decision: 'excluded',
    },
    productPublicationAuthorityEvidence: {
      contract: 'product-publication-authority-v1',
      threatModel: 'trusted-same-operator-account-v1',
      lease: {
        durableDatabaseBacked: true, project: 'candidate', queueRowId: 61, runId: 'run-61',
        sourceCommit: A, targetRemote: 'origin', targetRef: 'refs/heads/master',
        ownerIdentity: 'orbit-owner-61', worktreePath,
      },
      mutex: { serialized: true, repositoryIdentity: REPOSITORY },
      ownership: { isolatedWorktree: true, exactTargetIdentity: true, worktreePath },
      quiescence: { verified: true, naturalLane: true },
      remoteHeadCas: { fetchedImmediatelyBeforePush: true, expectedRemoteHead: B, observedBefore: B, observedAfter: C, staleRejected: true },
      integratedReachability: { verified: true, integratedCommit, containsCommit: integratedCommit, observedRemoteHead: C, remote: 'origin', ref: 'refs/heads/master' },
      receipts: { durable: true, agree: true, queueRowId: 61, sourceCommit: A, integratedCommit, finalState: 'SHIPPED' },
      rollback: { executable: true, pathScoped: true, commitScoped: true, preservesUnrelatedHistory: true, preservesProductionData: true, targetRef: 'refs/heads/master', worktreePath },
    },
    workspaceAdmission: { admitted: true, generation: 3 },
    canonicalMigrationProof: { ok: true, preservationVerified: true, canonicalRefCheckedOut: false },
    requirements: {
      repositoryIdentity: true,
      productPublicationAuthority: true,
      workspaceOwnership: true,
      canonicalMigration: true,
      targetIdentity: true,
      quiescent: true,
      aliasCoverage: true,
    },
    blockers: [],
    eligible: true,
    ...overrides,
  };
}

test('deterministic readiness excludes Orbit and refuses alias, permit, receipt, and admission ambiguity', () => {
  const qualified = buildPhase3BCanaryReadiness({ lanes: [eligibleLane()] });
  assert.equal(qualified.state, 'QUALIFIED_NOT_CUT_OVER');
  assert.equal(qualified.selectedLane.repositoryIdentity, REPOSITORY);

  for (const lane of [
    eligibleLane({ aliases: ['orbit'], orbitExcluded: true }),
    eligibleLane({ requirements: { ...eligibleLane().requirements, aliasCoverage: false } }),
    eligibleLane({ unfinishedPermits: 1 }),
    eligibleLane({ contradictoryReceipts: 1 }),
    eligibleLane({ activePublicationAttempts: 1 }),
  ]) {
    const blocked = buildPhase3BCanaryReadiness({ lanes: [lane] });
    assert.equal(blocked.state, 'BLOCKED');
    assert.equal(blocked.selectedLane, null);
  }

  const aliasCollision = buildPhase3BCanaryReadiness({
    lanes: [eligibleLane({ aliases: ['one'] }), eligibleLane({ aliases: ['two'] })],
  });
  assert.equal(aliasCollision.state, 'BLOCKED');
  assert.equal(aliasCollision.selectedLane, null);
  assert.ok(aliasCollision.blockers.includes('repository-identity-duplicated'));
});

test('cutover has no dual-writer interval, kill switch never restores legacy, and stale permits fail', () => {
  const db = new Database(':memory:');
  const gate = new PublicationWriterGateStore(db);
  gate.initializeLane({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', mode: LANE_MODES.LEGACY, createdBy: 'test' });
  const cutover = cutOverQualifiedLane({
    gateStore: gate,
    lane: eligibleLane(),
    killSwitchVerified: true,
    activeState: { attempts: 0, intents: 0, unfinishedPermits: 0, contradictoryReceipts: 0 },
  });
  assert.equal(cutover.ok, true);
  assert.equal(cutover.state, 'ARMED_NOT_EXERCISED');
  assert.equal(gate.latestLane(REPOSITORY).mode, LANE_MODES.AUTHORITY);
  assert.equal(gate.issuePermit({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', writerSite: 'legacy', mutationIdentity: 'legacy-1' }).result, WRITER_GATE_RESULTS.PROPOSAL_ONLY);
  const authority = gate.issuePermit({
    repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', writerSite: 'authority', mutationIdentity: 'authority-1',
    requestedWriter: 'authority', authorityGeneration: 7, workspaceGeneration: 3, workspaceEligible: true,
  });
  assert.equal(authority.result, WRITER_GATE_RESULTS.AUTHORITY_PERMIT);
  const stale = gate.consumePermit({ ...authority.permit, laneGeneration: 999 });
  assert.equal(stale.result, WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION);
  const paused = activateCanaryKillSwitch({ gateStore: gate, repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', createdBy: 'test' });
  assert.equal(paused.ok, true);
  assert.equal(gate.latestLane(REPOSITORY).mode, LANE_MODES.PAUSED);
  assert.equal(gate.issuePermit({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', writerSite: 'legacy', mutationIdentity: 'legacy-2' }).result, WRITER_GATE_RESULTS.PAUSED);
  db.close();
});

function receiptInput(overrides = {}) {
  return {
    repositoryIdentity: REPOSITORY,
    gitCommonDir: 'C:/repo/.git',
    targetRemote: 'origin',
    targetRef: 'refs/heads/master',
    queueRowId: 61,
    rootRowId: 60,
    attemptId: 'attempt-1',
    ownershipGeneration: 3,
    candidateCommit: A,
    candidateProvenance: 'verified_run_candidate',
    ownedBaseline: B,
    observedUpstreamTip: B,
    preparedCommit: C,
    publishedTip: C,
    intentId: 'authority-intent-1',
    authorityGeneration: 7,
    terminalState: 'DELIVERED',
    upstreamContainment: { verified: true, remote: 'origin', ref: 'refs/heads/master', observedTip: C, containsCommit: C, verifier: 'ls-remote-and-merge-base' },
    settlementIdentity: 'settlement-61-1',
    createdBy: 'phase3b-test',
    ...overrides,
  };
}

test('one durable intent survives restart and upstream movement without split identity', () => {
  const db = new Database(':memory:');
  let intents = new PublicationAuthorityIntentStore(db);
  const created = intents.createIntent(receiptInput());
  assert.equal(created.inserted, true);
  intents.appendState({ intentId: created.intent.intentId, state: 'RECEIVED', evidence: { candidateCommit: A } });
  intents = new PublicationAuthorityIntentStore(db);
  assert.equal(intents.nextAction(created.intent.intentId).action, 'prepare');
  intents.appendState({ intentId: created.intent.intentId, state: 'PREPARED', evidence: { preparedCommit: C, upstreamTip: B } });
  assert.equal(validatePreparationAgainstUpstream({ preparationBase: B, observedUpstreamTip: D }).result, 'preparation_invalidated');
  intents.appendState({ intentId: created.intent.intentId, state: 'PREPARATION_INVALIDATED', evidence: { previousUpstreamTip: B, observedUpstreamTip: D } });
  assert.equal(intents.nextAction(created.intent.intentId).action, 'reprepare');
  intents.appendState({ intentId: created.intent.intentId, state: 'PREPARED', evidence: { preparedCommit: D, upstreamTip: D, reprepareCount: 1, reprepareLimit: 2 } });
  assert.equal(intents.nextAction(created.intent.intentId).action, 'publish');
  const replay = intents.createIntent(receiptInput());
  assert.equal(replay.replay, true);
  assert.equal(intents.snapshot().intents.length, 1);
  db.close();
});

test('restart after every durable authority state resumes one bounded action', () => {
  const db = new Database(':memory:');
  const states = [
    ['RECEIVED', 'prepare'],
    ['PREPARED', 'publish'],
    ['PUSHED', 'verify_containment'],
    ['CONTAINED', 'mint_receipt'],
    ['RECEIPT_RECORDED', 'settle'],
    ['SETTLED', 'complete'],
    ['CONFLICT', 'stop_named_conflict'],
    ['PAUSED', 'paused'],
  ];
  const initial = new PublicationAuthorityIntentStore(db);
  initial.createIntent(receiptInput({ intentId: 'restart-each-state' }));
  for (const [state, action] of states) {
    new PublicationAuthorityIntentStore(db).appendState({ intentId: 'restart-each-state', state, evidence: { state } });
    assert.equal(new PublicationAuthorityIntentStore(db).nextAction('restart-each-state').action, action);
  }
  db.close();
});

test('receipt-authoritative settlement is transactional, idempotent, and refuses legacy manufacture', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE projected_rows (id INTEGER PRIMARY KEY, verdict TEXT, settlement_identity TEXT UNIQUE)');
  db.prepare('INSERT INTO projected_rows (id, verdict) VALUES (?, ?)').run(61, 'running');
  const receipts = new PublicationReceiptAuthorityStore(db);
  const terminal = receipts.recordTerminalReceipt(receiptInput());
  let applications = 0;
  const settle = () => receipts.settleDeliveredReceipt({
    intentId: 'authority-intent-1',
    applySettlement: receipt => {
      applications += 1;
      db.prepare('UPDATE projected_rows SET verdict = ?, settlement_identity = ? WHERE id = ?')
        .run('shipped', receipt.settlementIdentity, receipt.queueRowId);
      return { verdict: 'shipped' };
    },
  });
  const first = settle();
  const replay = settle();
  assert.equal(terminal.ok, true);
  assert.equal(first.inserted, true);
  assert.equal(replay.replay, true);
  assert.equal(applications, 1);
  assert.equal(db.prepare('SELECT verdict FROM projected_rows WHERE id = 61').get().verdict, 'shipped');
  assert.throws(() => receipts.recordTerminalReceipt(receiptInput({ intentId: 'legacy-intent', candidateProvenance: 'legacy_integrated_commit_hash' })), /verified candidate/i);
  const contradiction = receipts.recordTerminalReceipt(receiptInput({ publishedTip: D, upstreamContainment: { verified: true, remote: 'origin', ref: 'refs/heads/master', observedTip: D, containsCommit: D, verifier: 'ls-remote-and-merge-base' } }));
  assert.equal(contradiction.result, 'identity_contradiction');
  db.close();
});

test('genuine conflict remains exact and non-retryable after authority death/restart', () => {
  const db = new Database(':memory:');
  let receipts = new PublicationReceiptAuthorityStore(db);
  const conflict = receipts.recordTerminalReceipt(receiptInput({
    terminalState: 'CONFLICT', publishedTip: null, upstreamContainment: null,
    conflictingPaths: ['src/z.js', 'src/a.js'], preservationRef: 'refs/heads/run/q61',
  }));
  receipts = new PublicationReceiptAuthorityStore(db);
  const replay = receipts.recordTerminalReceipt(receiptInput({
    terminalState: 'CONFLICT', publishedTip: null, upstreamContainment: null,
    conflictingPaths: ['src/a.js', 'src/z.js'], preservationRef: 'refs/heads/run/q61',
  }));
  assert.equal(conflict.receipt.retryable, false);
  assert.deepEqual(conflict.receipt.conflictingPaths, ['src/a.js', 'src/z.js']);
  assert.equal(replay.replay, true);
  assert.equal(receipts.snapshot().receipts.length, 1);
  db.close();
});
