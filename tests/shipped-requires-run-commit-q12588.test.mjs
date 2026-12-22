// Shipped is never credited to a commit the run did not make.
//
// ChrisPC q12588 (#7927b, 2026-10-01): the run made no commit (run/q12588 sat
// on its launch head), its work stayed uncommitted in the run worktree, and the
// agent's last words were "the outcome is Partial" — but its report delivery
// was refused, so no durable report existed. Process exit was 0. While it ran,
// a publication turn landed bdcdc9254 ("[orbit skip] completion log authority
// correction ...") on master and pushed it. The legacy run window lists every
// commit anyone landed while the run was alive; the exit path offered all of
// them to the remote-containment check (#7826, d1c17e231) and credited the
// first one origin contained. The row settled Shipped, verdict_source
// inferred, reported/verified commit bdcdc9254, "Published run commit
// bdcdc9254".
//
// Real temporary repository, real bare origin, real run worktree, real Orbit
// database, real run-truth derivation. No mocked Git.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  git, checkout, launchHead, olderCommit, db, queue, exitPublicationObservation, completionVerdictForRow, observeRemoteContainment, foreignCommitDuringRun, launchRun, rowNow, reasonOf, recordAgentReport, processExit, assertNoCommitCredited, publishedOwnedRun, assertOwnedPublication,
} from './helpers/shipped-requires-run-commit-q12588-fixture.mjs';

// ─────────────────────────────────────────────────────────────────────────────

test('the exit path offers only run-owned commits for publication, never the run time window', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf('const _publicationCandidates = [');
  assert.ok(start > 0);
  const candidates = server.slice(start, server.indexOf(';', start));
  assert.match(candidates, /_recordedCommitEvents/);
  assert.match(candidates, /_completionCommitHash/);
  assert.doesNotMatch(candidates, /_runWindowCommits/, 'the run window holds commits other actors landed');
});

test('q12588: no run commit, foreign commit published during the run, uncommitted work, exit 0 settles Partial with no commit credited', async () => {
  const run = launchRun({ dirty: true });
  const foreign = foreignCommitDuringRun('q12588');
  assert.equal(git(checkout, ['rev-list', '--count', `master..${run.runBranch}`]), '0', 'the run branch holds no commit');

  // The defect: the time-window candidate list contained the foreign commit
  // and origin contains it, so containment alone "confirmed" it.
  const windowObservation = exitPublicationObservation([foreign], await observeRemoteContainment([foreign]));
  assert.deepEqual(windowObservation, { publicationConfirmed: true, publishedCommit: foreign });

  // The exit path now offers only run-owned candidates: no commit-time record
  // and no attributed commit means none.
  const { runTruth } = await processExit(run.id, { candidates: [] });
  assert.equal(runTruth.provenance.reason, 'preserved-uncommitted-work');

  const row = rowNow(run.id);
  assert.equal(row.verdict, 'partial');
  assert.equal(row.status, 'partial');
  assertNoCommitCredited(run.id, 'q12588');
  const reason = reasonOf(run.id);
  assert.equal(reason.state, 'WORK_NOT_COMMITTED');
  assert.equal(reason.evidence.completionFacts.uncommittedWork, true);
  assert.equal(reason.evidence.recoveryPath, run.worktreePath);
});

test('worktree HEAD == the pre-existing master tip, named and confirmed on origin, is never credited', async () => {
  // Worktree HEAD == the master tip that existed at launch, named as the
  // attributed commit and confirmed on origin. Agent reported nothing.
  const run = launchRun();
  await processExit(run.id, { candidates: [launchHead], completionCommit: launchHead });
  assert.equal(rowNow(run.id).verdict, 'failed', 'no run commit, no agent Partial, no uncommitted work');
  assertNoCommitCredited(run.id, 'launch head');
  assert.equal(reasonOf(run.id).headline, 'The run ended without a published commit');
});

test('a commit older than the launch head is not this run\'s work either', async () => {
  const run = launchRun();
  recordAgentReport(run.id, 'Shipped');
  const { runTruth } = await processExit(run.id, { candidates: [olderCommit], completionCommit: olderCommit });
  assert.equal(runTruth.integrated, 'no');
  assert.equal(runTruth.provenance.reason, 'attributed-commit-predates-run');
  assert.equal(rowNow(run.id).verdict, 'failed');
  assertNoCommitCredited(run.id, 'pre-launch ancestor');
});

test('agent-reported Partial with no run commit and a clean worktree settles Partial, never Shipped', async () => {
  const run = launchRun();
  foreignCommitDuringRun(`partial-${run.id}`);
  recordAgentReport(run.id, 'Partial');
  await processExit(run.id, { candidates: [] });
  const row = rowNow(run.id);
  assert.equal(row.verdict, 'partial');
  assert.equal(row.report_status, 'Partial', "the agent's word survives");
  assertNoCommitCredited(run.id, 'agent Partial');
  assert.equal(reasonOf(run.id).state, 'WORK_NOT_COMMITTED');
});

test('agent-reported Failed is never upgraded, even with uncommitted work', async () => {
  const run = launchRun({ dirty: true });
  recordAgentReport(run.id, 'Failed');
  await processExit(run.id, { candidates: [] });
  assert.equal(rowNow(run.id).verdict, 'failed');
  assertNoCommitCredited(run.id, 'agent Failed');
});

test('q13211 shape: deploy-only exit without provider evidence stays verification pending, never fails for lacking a commit', async () => {
  const run = launchRun({ expectedOutcome: 'deploy' });
  await processExit(run.id, { candidates: [] });
  const row = rowNow(run.id);
  const reason = reasonOf(run.id);
  assert.equal(row.verdict, 'evidence_incomplete');
  assert.notEqual(row.status, 'failed');
  assert.equal(row.verification_status, 'pending');
  assert.equal(reason.headline, 'Deployment verification pending');
  assert.equal(reason.evidence.deploymentSatisfied, false);
  assert.doesNotMatch(reason.headline, /published commit/i);
});

test('deploy-only exit ships from a provider READY deployment id', async () => {
  const run = launchRun({ expectedOutcome: 'deploy' });
  await processExit(run.id, { candidates: [], deployment: {
    ready: true, unavailable: false, provider: 'vercel', deploymentId: 'dpl_9QHcJnPGripj1gRvUrw6FAkkhScU', state: 'READY',
  } });
  const row = rowNow(run.id);
  const reason = reasonOf(run.id);
  assert.equal(row.verdict, 'shipped', JSON.stringify(reason));
  assert.equal(row.status, 'completed');
  assert.equal(reason.evidence.deploymentId, 'dpl_9QHcJnPGripj1gRvUrw6FAkkhScU');
  assert.equal(reason.evidence.deploymentBasis, 'provider-ready');
  assert.equal(reason.evidence.commit, null);
});

test('deploy-only exit may use the run report deployment id only when the provider is unavailable', async () => {
  for (const [unavailable, expectedVerdict] of [[true, 'shipped'], [false, 'evidence_incomplete']]) {
    const run = launchRun({ expectedOutcome: 'deploy' });
    queue.setPtyReportSignal(run.id, { report: {
      STATUS: 'Shipped', IMPLEMENTATION: 'none', MISSING_SCOPE: 'none', VERIFICATION_STATUS: 'pending',
      SUMMARY: 'Preview deployment completed.', FILES: 'none', COMMIT: 'none',
      NOTES: 'Deployment dpl_9QHcJnPGripj1gRvUrw6FAkkhScU at an immutable preview URL.',
      VERIFICATION: 'none declared', TOKENS: 'unknown',
    } });
    await processExit(run.id, { candidates: [], deployment: {
      ready: false, unavailable, provider: 'vercel', state: unavailable ? null : 'BUILDING',
      reason: unavailable ? 'deploy: API error — unavailable' : 'deploy in progress',
    } });
    const row = rowNow(run.id);
    assert.equal(row.verdict, expectedVerdict, JSON.stringify(reasonOf(run.id)));
    assert.notEqual(row.status, 'failed');
    if (unavailable) {
      assert.equal(reasonOf(run.id).evidence.deploymentBasis, 'agent-report-provider-unavailable');
    } else {
      assert.equal(reasonOf(run.id).headline, 'Deployment verification pending');
    }
  }
});

test('expected_outcome none never fails for a missing published commit even when inferred', async () => {
  const run = launchRun({ expectedOutcome: 'none', expectedOutcomeSource: 'inferred' });
  await processExit(run.id, { candidates: [] });
  assert.equal(rowNow(run.id).verdict, 'shipped', JSON.stringify(reasonOf(run.id)));
  assert.equal(rowNow(run.id).status, 'completed');
  assert.doesNotMatch(reasonOf(run.id).headline, /published commit/i);
});

test('regression: a real run commit beyond the launch head, published to origin, still settles Shipped', async () => {
  const run = launchRun();
  writeFileSync(join(run.worktreePath, 'feature.txt'), 'the run\'s own work');
  git(run.worktreePath, ['add', 'feature.txt']);
  git(run.worktreePath, ['commit', '-m', `[Orbit] Prompt #${run.promptNumber} — the run's own work`]);
  const runCommit = git(run.worktreePath, ['rev-parse', 'HEAD']);
  git(checkout, ['checkout', '-q', 'master']);
  git(checkout, ['merge', '-q', '--no-edit', run.runBranch]);
  git(checkout, ['push', 'origin', 'master']);
  assert.equal(git(checkout, ['merge-base', '--is-ancestor', launchHead, runCommit]), '');

  await processExit(run.id, { candidates: [runCommit], completionCommit: runCommit });
  const row = rowNow(run.id);
  assert.equal(row.verdict, 'shipped', JSON.stringify(reasonOf(run.id)));
  assert.equal(row.status, 'completed');
  const reason = reasonOf(run.id);
  assert.equal(reason.state, 'SHIPPED');
  assert.equal(reason.evidence.commit, runCommit);
  assert.equal(reason.evidence.completionFacts.published, 'yes');
});

// ChrisPC q12592 (#7926d, 2026-10-01, settled with 60459c0f1 live): the run
// committed 3e3c5b10f on run/q12592 and Orbit integrated it into local master,
// but the push to origin was refused, so it was not on origin at settlement.
// The agent reported Partial. A test commit made in a scratch repository under
// the run's hook environment had recorded the launch head 60459c0f1 as a run
// commit; origin contains it, so the exit observation named it published and
// attributed. The launch-commit rule then discarded every named commit, the
// run's own verified commit included: commit null, publishedCommit 60459c0f1,
// "The agent reported Partial and the run made no commit".
test('q12592: a real run commit integrated locally but not published keeps its commit and settles Partial', async () => {
  // Launched on the current master tip, as q12592 launched on 60459c0f1.
  const tip = git(checkout, ['rev-parse', 'master']);
  assert.equal(git(checkout, ['rev-parse', 'origin/master']), tip);
  const run = launchRun({ base: tip });
  writeFileSync(join(run.worktreePath, 'subtask.txt'), "the run's own work");
  git(run.worktreePath, ['add', 'subtask.txt']);
  git(run.worktreePath, ['commit', '-m', `[Orbit] Prompt #${run.promptNumber} — the run's own work`]);
  const runCommit = git(run.worktreePath, ['rev-parse', 'HEAD']);
  git(checkout, ['checkout', '-q', 'master']);
  git(checkout, ['merge', '-q', '--ff-only', run.runBranch]);
  // Integrated into local canonical; the push was refused, origin lags.
  assert.notEqual(git(checkout, ['rev-parse', 'origin/master']), runCommit);
  db.prepare(`UPDATE prompts SET commit_verified_hash = ?, reported_commit_hash = ?, integrated_commit_hash = ?,
    integration_base_hash = ? WHERE id = ?`).run(runCommit, runCommit.slice(0, 9), runCommit, tip, run.id);
  recordAgentReport(run.id, 'Partial');

  // The recorded candidates as q12592 held them: the launch head, then the run commit.
  const { observation } = await processExit(run.id, {
    candidates: [tip, runCommit], completionCommit: runCommit, integrationCommit: runCommit,
  });
  assert.equal(observation.publishedCommit, tip, 'the defect input: origin contains the launch head');

  const row = rowNow(run.id);
  const reason = reasonOf(run.id);
  assert.equal(row.verdict, 'partial', JSON.stringify(reason));
  assert.equal(row.status, 'partial');
  assert.equal(row.report_status, 'Partial');
  assert.equal(reason.evidence.commit, runCommit, 'the run commit stays recorded');
  assert.equal(reason.evidence.completionFacts.committed, true);
  assert.equal(reason.evidence.completionFacts.integrated, 'yes');
  assert.notEqual(reason.evidence.completionFacts.published, 'yes');
  assert.equal(reason.state, 'INTEGRATED_NOT_PUBLISHED');
  assert.match(reason.headline, new RegExp(`^The run committed ${runCommit.slice(0, 12)}; it is integrated locally but not yet on `));
  assert.doesNotMatch(reason.headline, /made no commit/);
  assert.equal(reason.evidence.publishedCommit, null, "the launch commit is never this run's publishedCommit");
  assert.notEqual(reason.evidence.publicationConfirmed, true);
  assert.doesNotMatch(JSON.stringify(reason.evidence.canonicalCompletion || null), /PUSHED/);
});

test('#7954 shape: the mutable integration base equals owned published work; pending verification survives', async () => {
  const run = publishedOwnedRun();
  assert.notEqual(rowNow(run.id).initial_head, run.commit);
  assert.equal(rowNow(run.id).integration_base_hash, run.commit);
  const { runTruth } = await processExit(run.id, { candidates: [run.commit], completionCommit: run.commit, integrationCommit: run.commit });
  assert.equal(runTruth.provenance.reason, 'novel-commit-is-ancestor-of-authoritative-canonical');
  assertOwnedPublication(run);
  assert.equal(rowNow(run.id).delivery_status, 'shipped');
  assert.equal(rowNow(run.id).verification_status, 'pending');
  assert.equal(rowNow(run.id).report_status, 'Shipped');
  assert.equal(completionVerdictForRow(rowNow(run.id)).outcomeLabel, 'Shipped · Verification pending');
});

test('authoritative launch identity outranks legacy initial_head and the mutable integration tip', async () => {
  const run = publishedOwnedRun({ staleInitialHead: true });
  assert.equal(rowNow(run.id).initial_head, run.commit, 'legacy snapshot can differ from the actual launch');
  await processExit(run.id, { candidates: [run.commit], completionCommit: run.commit, integrationCommit: run.commit });
  assertOwnedPublication(run);
});

test('the actual launch head is excluded even when the legacy initial snapshot names an older commit', async () => {
  const base = git(checkout, ['rev-parse', 'master']);
  const run = launchRun({ base });
  const metadata = JSON.parse(rowNow(run.id).metadata);
  metadata.canonicalRunIdentity = { baselineCommit: base };
  db.prepare('UPDATE prompts SET initial_head = ?, metadata = ? WHERE id = ?')
    .run(olderCommit, JSON.stringify(metadata), run.id);
  await processExit(run.id, { candidates: [base], completionCommit: base });
  assertNoCommitCredited(run.id, 'authoritative launch head');
});

test('fresh owned publication repairs the false Failed evidence through the existing finalization authority', async () => {
  const run = publishedOwnedRun();
  // The persisted #7954 contradiction: ownership/report/dimensions survived,
  // while the prior planner credited no commit and denied publication.
  db.prepare(`UPDATE prompts SET status = 'failed', verdict = 'failed', terminal_reason = ? WHERE id = ?`)
    .run(JSON.stringify({ state: 'FAILED', headline: 'The run ended without a published commit',
      evidence: { source: 'process-exit-attribution', commit: null, completionFacts: { processEnded: true, committed: false,
        integrated: 'yes', published: 'no', verification: 'unverified' } } }), run.id);
  const { settled } = await processExit(run.id, { candidates: [run.commit], completionCommit: run.commit, integrationCommit: run.commit, remoteReverification: true });
  assert.equal(settled.changed, true, settled.reason);
  assertOwnedPublication(run);
  assert.equal(rowNow(run.id).report_status, 'Shipped');
  assert.equal(rowNow(run.id).verification_status, 'pending');
});

test('published incomplete implementation and legacy unclassified Partial retain negative reports', async () => {
  for (const implementation of ['incomplete', null]) {
    const run = publishedOwnedRun({ status: 'Partial', implementation });
    await processExit(run.id, { candidates: [run.commit], completionCommit: run.commit, integrationCommit: run.commit });
    assertOwnedPublication(run, 'partial');
    const row = rowNow(run.id);
    assert.equal(row.report_status, 'Partial');
    assert.equal(row.implementation_completeness, implementation);
    assert.equal(row.missing_scope, implementation ? 'restore flow' : null);
    assert.equal(completionVerdictForRow(row).verdict, 'partial');
    if (implementation) assert.equal(row.verification_status, 'pending');
  }
});

test('a published owned commit retains the original Failed report and pending verification', async () => {
  const run = publishedOwnedRun({ status: 'Failed' });
  await processExit(run.id, { candidates: [run.commit], completionCommit: run.commit, integrationCommit: run.commit });
  assertOwnedPublication(run, 'failed');
  assert.equal(rowNow(run.id).report_status, 'Failed');
  assert.equal(rowNow(run.id).verification_status, 'pending');
});
