import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import {
  PublicationReceiptAuthorityStore,
  publicationReceiptEligibilityForRow,
  validatePreparationAgainstUpstream,
} from '../src/publication-authority-receipts.js';
import {
  configurePublicationWriterGateRuntime,
  LANE_MODES,
  PublicationWriterGateStore,
  publicationWriterGateRuntime,
  resetPublicationWriterGateRuntimeForTests,
  WRITER_GATE_RESULTS,
} from '../src/publication-writer-gate.js';
import {
  buildPhase3AWriterGateManifest,
  validatePhase3AWriterGateManifest,
} from '../scripts/publication-writer-gate-guard.mjs';
import { buildPublicationAuthorityCensus } from '../scripts/audit-publication-authorities.mjs';
import { buildPhase3AReadiness } from '../scripts/publication-authority-phase3a-readiness.mjs';
import { publishCanonicalCommit } from '../src/canonical-ref-publisher.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);
const REPOSITORY = `git-common-dir:${'1'.repeat(64)}`;

function receiptInput(overrides = {}) {
  return {
    repositoryIdentity: REPOSITORY,
    gitCommonDir: 'C:/repo/.git',
    targetRemote: 'origin',
    targetRef: 'refs/heads/master',
    queueRowId: 41,
    rootRowId: 40,
    attemptId: 'attempt-1',
    ownershipGeneration: 3,
    candidateCommit: A,
    candidateProvenance: 'verified_run_candidate',
    ownedBaseline: B,
    observedUpstreamTip: B,
    preparedCommit: C,
    publishedTip: C,
    intentId: 'psi_contract_1',
    authorityGeneration: 7,
    terminalState: 'DELIVERED',
    upstreamContainment: {
      verified: true,
      remote: 'origin',
      ref: 'refs/heads/master',
      observedTip: C,
      containsCommit: C,
      verifier: 'git-merge-base-and-ls-remote',
    },
    settlementIdentity: 'settlement-41-1',
    createdBy: 'phase3a-test',
    ...overrides,
  };
}

test('authoritative receipt replay is immutable and contradictory identity fails closed', () => {
  const db = new Database(':memory:');
  const store = new PublicationReceiptAuthorityStore(db);
  const first = store.recordTerminalReceipt(receiptInput());
  const replay = store.recordTerminalReceipt(receiptInput());
  assert.equal(first.ok, true);
  assert.equal(first.inserted, true);
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(store.snapshot().receipts.length, 1);

  for (const changed of [
    { candidateCommit: D },
    { repositoryIdentity: `git-common-dir:${'2'.repeat(64)}` },
    { targetRef: 'refs/heads/release' },
    { terminalState: 'CONFLICT', publishedTip: null, upstreamContainment: null, conflictingPaths: ['src/a.js'], preservationRef: 'refs/heads/run/q41' },
  ]) {
    const result = store.recordTerminalReceipt(receiptInput(changed));
    assert.equal(result.ok, false);
    assert.equal(result.result, WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION);
  }
  const reusedSettlement = store.recordTerminalReceipt(receiptInput({
    intentId: 'psi_contract_2',
    queueRowId: 42,
    rootRowId: 42,
    attemptId: 'attempt-2',
  }));
  assert.equal(reusedSettlement.ok, false);
  assert.equal(reusedSettlement.result, WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION);
  assert.equal(store.snapshot().receipts.length, 1);
  assert.equal(store.snapshot().contradictions.length, 5);
  db.close();
});

test('legacy projections, no-change outcomes, Partial, and Failed cannot mint receipts', () => {
  const db = new Database(':memory:');
  const store = new PublicationReceiptAuthorityStore(db);
  assert.equal(publicationReceiptEligibilityForRow({ expected_outcome: 'none', report_status: 'none' }).eligible, false);
  assert.equal(publicationReceiptEligibilityForRow({ report_status: 'partial', commit_verified_hash: A }).eligible, false);
  assert.equal(publicationReceiptEligibilityForRow({ report_status: 'failed', commit_verified_hash: A }).eligible, false);
  assert.throws(() => store.recordTerminalReceipt(receiptInput({
    candidateProvenance: 'legacy_integrated_commit_hash',
    upstreamContainment: null,
  })), /verified candidate|containment/i);
  assert.equal(store.snapshot().receipts.length, 0);
  db.close();
});

test('success requires independent upstream containment and movement invalidates preparation', () => {
  const db = new Database(':memory:');
  const store = new PublicationReceiptAuthorityStore(db);
  assert.throws(() => store.recordTerminalReceipt(receiptInput({ upstreamContainment: null })), /containment/i);
  assert.deepEqual(validatePreparationAgainstUpstream({ preparationBase: B, observedUpstreamTip: B }), {
    valid: true,
    result: 'preparation_current',
    preparationBase: B,
    observedUpstreamTip: B,
  });
  assert.equal(validatePreparationAgainstUpstream({ preparationBase: B, observedUpstreamTip: D }).result, 'preparation_invalidated');
  db.close();
});

test('one conflict receipt preserves exact paths and does not schedule retry', () => {
  const db = new Database(':memory:');
  const store = new PublicationReceiptAuthorityStore(db);
  const conflict = store.recordTerminalReceipt(receiptInput({
    terminalState: 'CONFLICT',
    publishedTip: null,
    upstreamContainment: null,
    conflictingPaths: ['src/z.js', 'src/a.js', 'src/a.js'],
    preservationRef: 'refs/heads/run/q41',
  }));
  assert.equal(conflict.ok, true);
  assert.deepEqual(conflict.receipt.conflictingPaths, ['src/a.js', 'src/z.js']);
  assert.equal(conflict.receipt.retryable, false);
  assert.equal(store.recordTerminalReceipt(receiptInput({
    terminalState: 'CONFLICT', publishedTip: null, upstreamContainment: null,
    conflictingPaths: ['src/a.js', 'src/z.js'], preservationRef: 'refs/heads/run/q41',
  })).replay, true);
  assert.equal(store.snapshot().receipts.length, 1);
  db.close();
});

test('durable lane gate is single-use, fail-closed, and has no dual-writer transition', () => {
  const db = new Database(':memory:');
  const gate = new PublicationWriterGateStore(db);
  const legacy = gate.initializeLane({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', mode: LANE_MODES.LEGACY, createdBy: 'migration' });
  const issued = gate.issuePermit({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', writerSite: 'legacy-publisher', mutationIdentity: 'mutation-1' });
  assert.equal(issued.result, WRITER_GATE_RESULTS.LEGACY_PERMIT);
  assert.equal(gate.consumePermit({ ...issued.permit, writerSite: 'legacy-publisher', mutationIdentity: 'mutation-1' }).ok, true);
  assert.equal(gate.consumePermit({ ...issued.permit, writerSite: 'legacy-publisher', mutationIdentity: 'mutation-1' }).result, WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION);
  assert.equal(gate.transitionLaneMode({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', expectedGeneration: legacy.generation, nextMode: LANE_MODES.PAUSED, createdBy: 'too-early' }).result, WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE);
  assert.equal(gate.completePermit({ permitId: issued.permit.permitId, outcome: 'legacy-mutation-complete' }).ok, true);

  const paused = gate.transitionLaneMode({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', expectedGeneration: legacy.generation, nextMode: LANE_MODES.PAUSED, createdBy: 'operator' });
  assert.equal(gate.issuePermit({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', writerSite: 'legacy-publisher', mutationIdentity: 'mutation-2' }).result, WRITER_GATE_RESULTS.PAUSED);
  assert.equal(gate.issuePermit({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', writerSite: 'authority', mutationIdentity: 'mutation-3', requestedWriter: 'authority' }).result, WRITER_GATE_RESULTS.PAUSED);

  const authority = gate.transitionLaneMode({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', expectedGeneration: paused.generation, nextMode: LANE_MODES.AUTHORITY, authorityGeneration: 9, workspaceGeneration: 2, createdBy: 'reviewed-cutover' });
  assert.equal(gate.issuePermit({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', writerSite: 'legacy-publisher', mutationIdentity: 'mutation-4' }).result, WRITER_GATE_RESULTS.PROPOSAL_ONLY);
  assert.equal(gate.issuePermit({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', writerSite: 'authority', mutationIdentity: 'mutation-5', requestedWriter: 'authority', authorityGeneration: 9, workspaceGeneration: 2, workspaceEligible: false }).result, WRITER_GATE_RESULTS.WORKSPACE_INELIGIBLE);
  assert.equal(gate.issuePermit({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', writerSite: 'authority', mutationIdentity: 'mutation-6', requestedWriter: 'authority', authorityGeneration: 9, workspaceGeneration: 2, workspaceEligible: true }).result, WRITER_GATE_RESULTS.AUTHORITY_PERMIT);
  assert.equal(gate.snapshot().lanes.filter(row => row.repositoryIdentity === REPOSITORY && row.current).length, 1);
  assert.equal(authority.generation, 3);
  db.close();
});

test('authority failure and identity/storage problems never reactivate legacy', () => {
  const db = new Database(':memory:');
  const gate = new PublicationWriterGateStore(db, { authorityAvailable: false });
  gate.initializeLane({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', mode: LANE_MODES.AUTHORITY, authorityGeneration: 1, workspaceGeneration: 1, createdBy: 'test' });
  assert.equal(gate.issuePermit({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', writerSite: 'authority', mutationIdentity: 'm1', requestedWriter: 'authority', authorityGeneration: 1, workspaceGeneration: 1, workspaceEligible: true }).result, WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE);
  assert.equal(gate.issuePermit({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/wrong/.git', writerSite: 'legacy', mutationIdentity: 'm2' }).result, WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION);
  db.close();
});

test('a configured paused production gate refuses before the canonical Git writer runs', () => {
  const db = new Database(':memory:');
  let identityResolutions = 0;
  const identityResolver = () => {
    identityResolutions += 1;
    return {
      ok: true,
      status: 'resolved',
      repositoryIdentity: REPOSITORY,
      gitCommonDir: 'C:/repo/.git',
      comparisonKey: 'c:/repo/.git',
    };
  };
  configurePublicationWriterGateRuntime({
    db,
    projects: { fixture: { path: 'C:/repo' } },
    identityResolver,
  });
  const runtime = publicationWriterGateRuntime();
  runtime.store.transitionLaneMode({
    repositoryIdentity: REPOSITORY,
    gitCommonDir: 'C:/repo/.git',
    expectedGeneration: 1,
    nextMode: LANE_MODES.PAUSED,
    createdBy: 'test-pause',
  });
  let gitCalls = 0;
  const result = publishCanonicalCommit({
    projectRoot: 'C:/repo',
    canonicalRef: 'refs/heads/master',
    newCommit: B,
    expectedOldCommit: A,
    caller: 'phase3a-test',
    runGit: () => { gitCalls += 1; return { ok: true, stdout: '' }; },
  });
  assert.equal(result.code, 'PUBLICATION_WRITER_GATE_REFUSED');
  assert.equal(result.writerGate.result, WRITER_GATE_RESULTS.PAUSED);
  assert.equal(gitCalls, 0);
  assert.equal(identityResolutions, 1, 'the configured repository identity must be reused at mutation time');
  resetPublicationWriterGateRuntimeForTests();
  db.close();
});

test('readiness ranks no lane unless every proof is present and never grants authority', () => {
  const report = buildPhase3AReadiness({
    writerGates: { baselineReviewedSiteCount: 200, reviewedSiteCount: 207, entries: Array.from({ length: 207 }, () => ({})) },
    workspaceEvidence: {
      inventory: { configuredProjectCount: 2, accountedProjectCount: 2 },
      lanes: [
        {
          repositoryIdentity: REPOSITORY,
          aliases: ['orbit'],
          targetRefs: [{ canonicalRef: 'refs/heads/master', remote: 'origin' }],
          inspection: { blockers: [], processEvidence: { complete: true, authority: 'authoritative-cwd' } },
        },
        {
          repositoryIdentity: `git-common-dir:${'2'.repeat(64)}`,
          aliases: ['candidate'],
          targetRefs: [{ canonicalRef: 'refs/heads/master', remote: 'origin' }],
          inspection: {
            expectedCommonDir: 'C:/candidate/.git', actualCommonDir: 'C:/candidate/.git',
            detached: true, registered: true,
            expectedBase: A, currentBase: A,
            cleanliness: { staged: [], tracked: [], untracked: [] },
            processEvidence: { complete: false, authority: 'executable-and-command-line-only' },
            blockers: [{ code: 'process-cwd-evidence-unavailable' }],
          },
        },
      ],
    },
  });
  assert.equal(report.proposedCanary, null);
  assert.equal(report.rankedEligibleLanes.length, 0);
  assert.equal(report.publicationAuthorityGranted, false);
  assert.equal(report.authorityReceiptCount, 0);
});

test('the Phase 0 semantic census becomes an exact 200-site executable writer gate manifest', async () => {
  const census = buildPublicationAuthorityCensus();
  const manifest = await buildPhase3AWriterGateManifest({ census });
  const checked = await validatePhase3AWriterGateManifest({ census, manifest });
  assert.equal(checked.ok, true);
  assert.equal(manifest.baselineReviewedSiteCount, 200);
  assert.ok(checked.reviewedSiteCount >= 200);
  assert.equal(new Set(manifest.entries.map(entry => entry.siteId)).size, checked.reviewedSiteCount);
  for (const entry of manifest.entries) {
    assert.ok(entry.disposition);
    assert.ok(entry.enforcement);
  }

  const missing = structuredClone(manifest);
  missing.entries.pop();
  assert.equal((await validatePhase3AWriterGateManifest({ census, manifest: missing })).ok, false);
  const bypass = structuredClone(manifest);
  bypass.entries[0].enforcement = 'direct-bypass';
  assert.equal((await validatePhase3AWriterGateManifest({ census, manifest: bypass })).ok, false);
  const reclassified = structuredClone(manifest);
  reclassified.entries[0].phase0Disposition = reclassified.entries[0].phase0Disposition === 'KEEP_INSIDE_AUTHORITY'
    ? 'PROPOSAL_ONLY'
    : 'KEEP_INSIDE_AUTHORITY';
  assert.equal((await validatePhase3AWriterGateManifest({ census, manifest: reclassified })).ok, false);
  const added = structuredClone(manifest);
  added.entries.push({ ...added.entries[0], siteId: 'pa-hostile-new-writer' });
  assert.equal((await validatePhase3AWriterGateManifest({ census, manifest: added })).ok, false);
});
