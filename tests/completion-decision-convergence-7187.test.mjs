// Prompt #7187 — completion facts converge through one authoritative decision path.
//
// Every assertion here is about the SAME decision function: normal settlement,
// automatic recheck, repair and manual correction all enter through
// settleCompletionDecision, which derives a verdict from the current fact
// ledger and hands exactly one request to applyCanonicalVerdict (queue.js).
//
// Real temporary repositories, a real temporary Orbit database, no mocked Git.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import {
  git, seed, origin, checkout, publishedCommit, localOnlyCommit, projects, queue, db, resolvePublicationDestination, EVIDENCE_KEYS, FACT_STATUS, submitCompletionFact, beginEvidenceObservation, readCurrentFact, listFactHistory, readEvidenceRetry, countScheduledEvidenceRetries, scheduleEvidenceRetry, settleCompletionDecision, deriveCompletionDecision, completionDecisionProjection, DECISION_STATES, scanCommitAttribution, shouldRecheckTerminalRow, statusForTerminalState, pillKindForTerminalState, insertRow, authoritativeWrites, authoritativeWriter, fact, testDir, settleCompletionDecisionWithGitEvidence, runGitTaskInWorker,
} from './helpers/completion-decision-convergence-fixture.mjs';

// ────────────────────────────────────────────────────────────────────────────
test('#7961 a deferred writer-gate refusal waits for identity and asks the same writer once more', async () => {
  for (const settles of [true, false]) {
    const row = insertRow({ commit: publishedCommit });
    const writes = [];
    const result = await settleCompletionDecisionWithGitEvidence({
      db, row, projectConfig: projects.fixture, correctionReason: 'remote_reverification',
      facts: [fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
        fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
        fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit })],
      prepareGitEvidence: queue.prepareCanonicalVerdictGitEvidenceRequest,
      collectGitEvidence: request => runGitTaskInWorker(request.projectRoot, 'canonical-verdict-git-evidence', request.payload, { timeout: 120_000 }),
      applyVerdict: (id, verdict, options) => {
        writes.push(verdict);
        // The shape queue.setVerdict returns when the gate answered with the
        // #7577 deferral. A definitive refusal (deferred:false) is final.
        if (writes.length === 1) return { changed: false, rejected: true, applied: false,
          reason: 'publication-writer-gate-authority_unavailable',
          writerGate: { enforced: true, result: 'authority_unavailable', deferred: settles,
            // A path with no hydration in flight and no recorded failure, so the
            // awaited answer is deterministic whatever this machine's load did
            // to the configured project's own startup hydration.
            reason: 'repository identity hydration pending', repositoryPath: join(testDir, 'deferred-7961') } };
        return authoritativeWriter(id, verdict, options);
      },
    });
    assert.equal(writes.length, settles ? 2 : 1, JSON.stringify(writes));
    if (settles) {
      assert.equal(result.verdictResult.rejected, undefined, JSON.stringify(result.verdictResult));
      assert.equal(db.prepare('SELECT verdict FROM prompts WHERE id=?').get(row.id).verdict, 'shipped');
    } else {
      assert.equal(result.verdictResult.rejected, true);
      assert.equal(db.prepare('SELECT verdict FROM prompts WHERE id=?').get(row.id).verdict, 'evidence_incomplete');
    }
  }
});


// ────────────────────────────────────────────────────────────────────────────
test('every decision state maps to the status its own verdict publishes', () => {
  // A state the shared vocabulary does not know falls through to `partial`, so
  // the sidebar and the API would disagree with the row the decision wrote.
  // The four states #7187 introduces are DECLARED, so no surface has to fall
  // through to the generic `partial` default and disagree with the row.
  const declared = {
    SHIPPED: 'completed',
    PARTIAL_IMPLEMENTATION: 'partial',
    INTEGRATED_NOT_PUBLISHED: 'integrated_not_published',
    ACCEPTANCE_EVIDENCE_MISSING: 'evidence_incomplete',
    ACCEPTANCE_TESTS_FAILED: 'failed',
    PUBLICATION_EVIDENCE_UNAVAILABLE: 'evidence_incomplete',
    PUBLICATION_CONFLICT: 'partial',
  };
  for (const [state, status] of Object.entries(declared)) {
    assert.equal(statusForTerminalState(state), status, `${state} status`);
    assert.ok(typeof pillKindForTerminalState(state) === 'string', `${state} renders a pill`);
  }
  // Every derivable state either agrees with the verdict it publishes or is a
  // pre-existing state this prompt does not re-map.
  const preExisting = new Set(['WORK_NOT_COMMITTED', 'WORK_NOT_INTEGRATED', 'FAILED']);
  for (const state of Object.values(DECISION_STATES)) {
    assert.ok(Object.hasOwn(declared, state) || preExisting.has(state), `${state} is declared or pre-existing`);
  }
  // WORK_NOT_INTEGRATED and REMOTE_STATUS_UNKNOWN are pre-existing states; the
  // three #7187 adds are declared alongside them rather than defaulting.
  assert.equal(pillKindForTerminalState('ACCEPTANCE_TESTS_FAILED'), 'failed');
  assert.equal(pillKindForTerminalState('PUBLICATION_CONFLICT'), 'uncommitted');
});

test('the publication destination is resolved once and honours gitPublish.branch', () => {
  const destination = resolvePublicationDestination(projects.fixture);
  assert.equal(destination.branch, 'main');
  assert.equal(destination.branchSource, 'gitPublish.branch');
  assert.equal(destination.remoteRef, 'refs/remotes/origin/main');
  assert.equal(destination.localRef, 'refs/heads/main');
  assert.equal(destination.pushRequired, true);
  // Publication asks the remote first; integration asks the local branch first.
  assert.deepEqual([...destination.publicationRefs], ['refs/remotes/origin/main', 'refs/heads/main']);
  assert.deepEqual([...destination.integrationRefs], ['refs/heads/main', 'refs/remotes/origin/main']);

  const unconfigured = resolvePublicationDestination({ path: checkout });
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.branchSource, 'fallback');

  // Legacy resolution — projectConfig.branch || default_branch || 'master' —
  // is exactly what pointed cadenze-api at origin/master.
  const legacyBranch = String(projects.fixture.branch || projects.fixture.default_branch || 'master');
  assert.equal(legacyBranch, 'master');
  assert.notEqual(legacyBranch, destination.branch);
});

test('regression: stale publication — the legacy branch and launch boundary refuse published work, the destination pass accepts it', () => {
  // The row that owns the published commit's prompt tag.
  const row = insertRow({ promptNumber: '7187', commit: null });
  git(checkout, ['fetch', 'origin', '--prune']);

  // BEFORE: canonical branch resolved as 'master' finds no publication refs at all.
  const legacyScan = scanCommitAttribution({
    projectRoot: checkout,
    row,
    canonicalBranch: 'master',
    launchBoundary: { startedAt: row.started_at, source: 'prompt-row' },
  });
  const legacyCandidate = legacyScan.ok
    ? legacyScan.candidates.find(entry => entry.hash === publishedCommit)
    : null;
  assert.ok(!legacyCandidate?.published, 'the legacy master-branch scan cannot prove publication');

  // BEFORE: even with the right branch, the pre-#7187 launch-boundary filter
  // dropped a commit made before the latest launch claim.
  const destination = resolvePublicationDestination(projects.fixture);
  const boundedScan = scanCommitAttribution({
    projectRoot: checkout,
    row,
    destination,
    launchBoundary: { startedAt: '2030-01-01T00:00:00.000Z', source: 'prompt-launch-attempt-history' },
  });
  const bounded = boundedScan.candidates.find(entry => entry.hash === publishedCommit);
  assert.ok(bounded, 'a published commit survives a later launch boundary');
  assert.equal(bounded.createdAfterLaunch, false);
  assert.equal(bounded.ancestorOfPublicationRef, true);
  assert.equal(bounded.provenance.acceptedByPublicationAncestry, true,
    'publication ancestry, not launch order, admits the commit');

  // AFTER: the destination-resolved scan proves publication on origin/main.
  const scan = scanCommitAttribution({
    projectRoot: checkout,
    row,
    destination,
    launchBoundary: { startedAt: row.started_at, source: 'prompt-row' },
  });
  const candidate = scan.candidates.find(entry => entry.hash === publishedCommit);
  assert.equal(scan.publicationDestination.branch, 'main');
  assert.equal(scan.publicationDestination.branchSource, 'gitPublish.branch');
  assert.equal(candidate.published, true);
  assert.equal(candidate.remotePublished, true);
  assert.equal(candidate.publishedRef, 'refs/remotes/origin/main');
});

test('published work settles shipped through the one authoritative writer', () => {
  const row = insertRow();
  const before = authoritativeWrites.length;
  const result = settleCompletionDecision({
    db,
    row,
    projectConfig: projects.fixture,
    facts: [
      fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
    ],
    correctionReason: 'remote_reverification',
    applyVerdict: authoritativeWriter,
  });
  assert.equal(result.decision.state, DECISION_STATES.SHIPPED);
  assert.equal(result.decision.verdict, 'shipped');
  assert.equal(result.decision.destination.branch, 'main');
  assert.equal(authoritativeWrites.length - before, 1, 'exactly one verdict request per evaluation');
  const fresh = db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id);
  assert.equal(fresh.verdict, 'shipped');
  assert.equal(fresh.status, 'completed');
  assert.equal(JSON.parse(fresh.terminal_reason).state, 'SHIPPED');
});

test('local-only commits: publication absent is integrated-not-published, and commit-only policy ships', () => {
  const pushRow = insertRow({ promptNumber: '7188' });
  const pushResult = settleCompletionDecision({
    db,
    row: pushRow,
    projectConfig: projects.fixture,
    facts: [
      fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: localOnlyCommit }),
      fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: localOnlyCommit }),
      fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.ABSENT, { sourceCommit: localOnlyCommit }),
    ],
    correctionReason: 'remote_reverification',
    applyVerdict: null,
  });
  assert.equal(pushResult.decision.state, DECISION_STATES.INTEGRATED_NOT_PUBLISHED);
  assert.equal(pushResult.decision.verdict, 'integrated_not_published');
  assert.equal(pushResult.decision.retryable, false, 'unpublished is a finding, not an unavailable observation');

  const commitOnly = deriveCompletionDecision({
    facts: pushResult.facts,
    destination: resolvePublicationDestination(projects.fixtureCommitOnly),
    row: pushRow,
  });
  assert.equal(commitOnly.state, DECISION_STATES.SHIPPED,
    'a commit-only project has no upstream to be absent from');
});

test('unavailable remote schedules exactly one bounded retry and never fabricates a conflict', () => {
  const row = insertRow({ promptNumber: '7189' });
  const first = settleCompletionDecision({
    db,
    row,
    projectConfig: projects.fixture,
    facts: [
      fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.UNAVAILABLE, { payload: { reason: 'remote-unreachable' } }),
    ],
    correctionReason: 'remote_reverification',
    applyVerdict: null,
  });
  assert.equal(first.decision.state, DECISION_STATES.PUBLICATION_EVIDENCE_UNAVAILABLE);
  assert.equal(first.decision.verdict, 'evidence_incomplete');
  assert.equal(first.decision.retryable, true);
  assert.equal(first.retry.attemptCount, 1);
  assert.equal(countScheduledEvidenceRetries(db, row.id, EVIDENCE_KEYS.PUBLICATION), 1);

  // A concurrent scheduling request cannot create a second retry for the key.
  const duplicate = scheduleEvidenceRetry(db, { queueRowId: row.id, evidenceKey: EVIDENCE_KEYS.PUBLICATION, reason: 'again' });
  assert.equal(duplicate.retry.attemptCount, 1, 'a duplicate callback does not consume the retry budget');
  assert.equal(countScheduledEvidenceRetries(db, row.id, EVIDENCE_KEYS.PUBLICATION), 1);

  // Budget exhaustion keeps the explicit unavailable state and a supported recheck path.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const dueAt = readEvidenceRetry(db, row.id, EVIDENCE_KEYS.PUBLICATION).nextEligibleAt;
    scheduleEvidenceRetry(db, { queueRowId: row.id, evidenceKey: EVIDENCE_KEYS.PUBLICATION, budget: 3, reason: 'exhaust', now: dueAt || '2026-10-04T00:00:00Z' });
  }
  const exhausted = readEvidenceRetry(db, row.id, EVIDENCE_KEYS.PUBLICATION);
  assert.equal(exhausted.state, 'exhausted');
  const afterExhaustion = deriveCompletionDecision({
    facts: { [EVIDENCE_KEYS.PUBLICATION]: readCurrentFact(db, row.id, EVIDENCE_KEYS.PUBLICATION) },
    destination: resolvePublicationDestination(projects.fixture),
    row,
  });
  assert.notEqual(afterExhaustion.state, DECISION_STATES.PUBLICATION_CONFLICT);
  assert.notEqual(afterExhaustion.verdict, 'shipped');
});

test('unavailable evidence never demotes an already-delivered row', () => {
  const row = insertRow({
    commit: publishedCommit,
    status: 'completed',
    verdict: 'shipped',
    terminalReason: { state: 'SHIPPED', headline: 'Shipped', evidence: { source: 'git_commit' } },
  });
  const result = settleCompletionDecision({
    db,
    row,
    projectConfig: projects.fixture,
    facts: [
      fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.UNAVAILABLE, { payload: { reason: 'fetch-failed' } }),
    ],
    correctionReason: 'remote_reverification',
    applyVerdict: authoritativeWriter,
  });
  assert.equal(result.verdictResult.suppressed, 'unavailable-evidence-cannot-demote');
  const fresh = db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id);
  assert.equal(fresh.verdict, 'shipped', 'a failed observation is not a negative answer');
  // The unavailable observation and its bounded retry are still recorded.
  assert.equal(readCurrentFact(db, row.id, EVIDENCE_KEYS.PUBLICATION).status, FACT_STATUS.UNAVAILABLE);
  assert.equal(countScheduledEvidenceRetries(db, row.id, EVIDENCE_KEYS.PUBLICATION), 1);
});

test('a genuine conflict is actionable, not endlessly retried', () => {
  const row = insertRow({ promptNumber: '7190' });
  const result = settleCompletionDecision({
    db,
    row,
    projectConfig: projects.fixture,
    facts: [
      fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: localOnlyCommit }),
      fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.CONFLICT, { payload: { reason: 'non-fast-forward' } }),
    ],
    correctionReason: 'remote_reverification',
    applyVerdict: null,
  });
  assert.equal(result.decision.state, DECISION_STATES.PUBLICATION_CONFLICT);
  assert.equal(result.decision.retryable, false);
  assert.equal(countScheduledEvidenceRetries(db, row.id, EVIDENCE_KEYS.PUBLICATION), 0);
});

test('missing reports and failed tests stay distinguishable, and publication never erases them', () => {
  const missing = insertRow({ promptNumber: '7191' });
  const missingResult = settleCompletionDecision({
    db,
    row: missing,
    projectConfig: projects.fixture,
    facts: [
      fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.ACCEPTANCE, FACT_STATUS.ABSENT, { payload: { reason: 'no verification report' } }),
    ],
    correctionReason: 'remote_reverification',
    applyVerdict: null,
  });
  assert.equal(missingResult.decision.state, DECISION_STATES.SHIPPED);
  assert.equal(missingResult.decision.verdict, 'shipped');
  assert.equal(missingResult.decision.verificationStatus, 'pending');

  const failed = insertRow({ promptNumber: '7192' });
  const failedResult = settleCompletionDecision({
    db,
    row: failed,
    projectConfig: projects.fixture,
    facts: [
      fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.ACCEPTANCE, FACT_STATUS.FAILED, { payload: { failing: ['gate the GitHub draft path too'] } }),
    ],
    correctionReason: 'remote_reverification',
    applyVerdict: null,
  });
  assert.equal(failedResult.decision.state, DECISION_STATES.SHIPPED);
  assert.equal(failedResult.decision.verdict, 'shipped');
  assert.notEqual(failedResult.decision.verificationStatus, missingResult.decision.verificationStatus,
    'missing tests and failed tests are different findings');
  // The failing report survives on the record.
  assert.deepEqual(readCurrentFact(db, failed.id, EVIDENCE_KEYS.ACCEPTANCE).payload.failing,
    ['gate the GitHub draft path too']);
});

test('duplicate callbacks converge on one outcome; stale observations cannot overwrite newer facts', () => {
  const row = insertRow({ promptNumber: '7193' });
  const olderVersion = beginEvidenceObservation(db, { queueRowId: row.id, evidenceKey: EVIDENCE_KEYS.PUBLICATION }).observationVersion;
  const newerVersion = beginEvidenceObservation(db, { queueRowId: row.id, evidenceKey: EVIDENCE_KEYS.PUBLICATION }).observationVersion;
  assert.ok(newerVersion > olderVersion);

  // The newer observation lands first; the older retry returns afterwards.
  const newer = submitCompletionFact(db, {
    queueRowId: row.id,
    evidenceKey: EVIDENCE_KEYS.PUBLICATION,
    status: FACT_STATUS.PRESENT,
    collector: 'newer-observation',
    observationVersion: newerVersion,
    sourceCommit: publishedCommit,
  });
  assert.equal(newer.accepted, true);

  const stale = submitCompletionFact(db, {
    queueRowId: row.id,
    evidenceKey: EVIDENCE_KEYS.PUBLICATION,
    status: FACT_STATUS.ABSENT,
    collector: 'older-retry',
    observationVersion: olderVersion,
  });
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'stale-observation-version');
  assert.equal(readCurrentFact(db, row.id, EVIDENCE_KEYS.PUBLICATION).status, FACT_STATUS.PRESENT,
    'completion order alone does not determine freshness');
  // Provenance is retained, not discarded.
  const history = listFactHistory(db, row.id, { evidenceKey: EVIDENCE_KEYS.PUBLICATION });
  assert.equal(history.length, 2);
  assert.equal(history.find(entry => entry.collector === 'older-retry').rejectionReason, 'stale-observation-version');

  // A duplicate callback replays the original decision instead of writing again.
  const replay = submitCompletionFact(db, {
    queueRowId: row.id,
    evidenceKey: EVIDENCE_KEYS.PUBLICATION,
    status: FACT_STATUS.PRESENT,
    collector: 'newer-observation',
    observationVersion: newerVersion,
    sourceCommit: publishedCommit,
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.accepted, true);
  assert.equal(listFactHistory(db, row.id, { evidenceKey: EVIDENCE_KEYS.PUBLICATION }).length, 2);
});

test('publication proven after restart updates the facts while missing acceptance evidence keeps the task unverified', async () => {
  const row = insertRow({ promptNumber: '7194' });
  settleCompletionDecision({
    db,
    row,
    projectConfig: projects.fixture,
    facts: [
      fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.UNAVAILABLE, { payload: { reason: 'remote-unreachable' } }),
      fact(EVIDENCE_KEYS.ACCEPTANCE, FACT_STATUS.ABSENT, { payload: { reason: 'no verification report' } }),
    ],
    correctionReason: 'remote_reverification',
    applyVerdict: authoritativeWriter,
  });
  const beforeRestart = db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id);
  assert.equal(beforeRestart.verdict, 'evidence_incomplete');
  const retryBefore = readEvidenceRetry(db, row.id, EVIDENCE_KEYS.PUBLICATION);
  assert.equal(retryBefore.attemptCount, 1);

  // ── Restart: a fresh module graph against the SAME durable database.
  const restarted = await import(`../src/completion-decision.js?restart=${randomUUID()}`);
  const restartedLedger = await import(`../src/completion-fact-ledger.js?restart=${randomUUID()}`);
  const retryAfterRestart = restartedLedger.readEvidenceRetry(db, row.id, EVIDENCE_KEYS.PUBLICATION);
  assert.equal(retryAfterRestart.attemptCount, 1, 'restart resumes the retry rather than multiplying it');
  assert.equal(countScheduledEvidenceRetries(db, row.id, EVIDENCE_KEYS.PUBLICATION), 1);

  const afterRestart = restarted.settleCompletionDecision({
    db,
    row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id),
    projectConfig: projects.fixture,
    facts: [{
      evidenceKey: EVIDENCE_KEYS.PUBLICATION,
      status: FACT_STATUS.PRESENT,
      collector: 'post-restart-collector',
      sourceCommit: publishedCommit,
    }],
    correctionReason: 'remote_reverification',
    applyVerdict: authoritativeWriter,
  });
  // The publication fact IS updated...
  assert.equal(readCurrentFact(db, row.id, EVIDENCE_KEYS.PUBLICATION).status, FACT_STATUS.PRESENT);
  assert.equal(afterRestart.factsChanged, true);
  assert.equal(afterRestart.decision.observations.publication, FACT_STATUS.PRESENT);
  // ...and the task is still NOT presented as fully verified.
  assert.equal(afterRestart.decision.state, DECISION_STATES.SHIPPED);
  assert.equal(afterRestart.decision.verdict, 'shipped');
  assert.equal(afterRestart.decision.verificationStatus, 'pending');
  assert.equal(readCurrentFact(db, row.id, EVIDENCE_KEYS.ACCEPTANCE).status, FACT_STATUS.ABSENT,
    'proving publication never erases missing acceptance evidence');
});

test('a shipped row carrying REMOTE_STATUS_UNKNOWN is not terminal and its repair is not refused for an unchanged verdict', () => {
  const row = insertRow({
    promptNumber: '7195',
    commit: publishedCommit,
    status: 'completed',
    verdict: 'shipped',
    terminalReason: { state: 'REMOTE_STATUS_UNKNOWN', headline: 'Publication not confirmed', evidence: { source: 'test' } },
  });
  db.prepare(`UPDATE prompts SET verdict_evidence = ? WHERE id = ?`)
    .run(JSON.stringify({ source: 'git_commit' }), row.id);
  assert.equal(shouldRecheckTerminalRow(db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id)), true,
    'an unobserved publication is never a settled row');

  const result = settleCompletionDecision({
    db,
    row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id),
    projectConfig: projects.fixture,
    facts: [
      fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
    ],
    correctionReason: 'remote_reverification',
    applyVerdict: authoritativeWriter,
  });
  assert.equal(result.decision.state, DECISION_STATES.SHIPPED);
  assert.notEqual(result.verdictResult?.reason, 'correction-did-not-change-verdict');
  const fresh = db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id);
  assert.equal(JSON.parse(fresh.terminal_reason).state, 'SHIPPED',
    'fresh publication evidence updates a stale state even when the verdict is unchanged');
  const history = queue.getVerdictHistoryForRow(row.id);
  assert.ok(history.some(entry => String(entry.message || '').includes('terminal-state-refreshed-from-fresh-evidence')),
    'the refresh is recorded as its own event, not a phantom shipped -> shipped correction');
});

test('a manual adjudication uses the same decision function and cannot erase failing acceptance evidence', () => {
  const row = insertRow({ promptNumber: '7196' });
  const result = settleCompletionDecision({
    db,
    row,
    projectConfig: projects.fixture,
    facts: [
      fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.ACCEPTANCE, FACT_STATUS.FAILED, { payload: { failing: ['acceptance suite'] } }),
    ],
    adjudication: {
      verdict: 'shipped',
      actor: 'operator-a',
      note: 'Verified by hand against origin/main.',
      provenance: { route: 'test' },
    },
    correctionReason: 'manual_override',
    applyVerdict: authoritativeWriter,
  });
  assert.equal(result.decision.verdict, 'shipped');
  assert.equal(result.decision.adjudicated, true);
  assert.equal(result.decision.adjudication.derivedState, DECISION_STATES.SHIPPED);
  assert.equal(result.decision.adjudication.overridesUnprovenAcceptance, true);
  assert.equal(result.decision.adjudication.acceptanceEvidenceRetained, FACT_STATUS.FAILED);
  assert.equal(readCurrentFact(db, row.id, EVIDENCE_KEYS.ACCEPTANCE).status, FACT_STATUS.FAILED,
    'the operator override records the failing evidence it overrode');
});

test('25 concurrent completions converge on one authoritative outcome with agreeing projections', async () => {
  const rows = [];
  for (let index = 0; index < 25; index += 1) {
    rows.push(insertRow({ promptNumber: `72${String(index).padStart(2, '0')}` }));
  }
  const shapes = [
    { publication: FACT_STATUS.PRESENT, acceptance: null, state: DECISION_STATES.SHIPPED },
    { publication: FACT_STATUS.ABSENT, acceptance: null, state: DECISION_STATES.INTEGRATED_NOT_PUBLISHED },
    { publication: FACT_STATUS.UNAVAILABLE, acceptance: null, state: DECISION_STATES.PUBLICATION_EVIDENCE_UNAVAILABLE },
    { publication: FACT_STATUS.PRESENT, acceptance: FACT_STATUS.ABSENT, state: DECISION_STATES.SHIPPED },
    { publication: FACT_STATUS.PRESENT, acceptance: FACT_STATUS.FAILED, state: DECISION_STATES.SHIPPED },
  ];

  const settleOne = (row, shape) => settleCompletionDecision({
    db,
    row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id),
    projectConfig: projects.fixture,
    facts: [
      fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
      fact(EVIDENCE_KEYS.PUBLICATION, shape.publication, { sourceCommit: publishedCommit }),
      ...(shape.acceptance ? [fact(EVIDENCE_KEYS.ACCEPTANCE, shape.acceptance)] : []),
    ],
    correctionReason: 'remote_reverification',
    applyVerdict: authoritativeWriter,
  });

  // Normal settlement, then a supported repair/recheck pass over the same rows.
  const first = await Promise.all(rows.map((row, index) =>
    Promise.resolve().then(() => settleOne(row, shapes[index % shapes.length]))));
  const second = await Promise.all(rows.map((row, index) =>
    Promise.resolve().then(() => settleOne(row, shapes[index % shapes.length]))));

  rows.forEach((row, index) => {
    const shape = shapes[index % shapes.length];
    assert.equal(first[index].decision.state, shape.state, `row ${row.id} settles to its evidence`);
    assert.equal(second[index].decision.state, shape.state, `row ${row.id} converges idempotently`);
    assert.equal(second[index].decision.verdict, first[index].decision.verdict,
      'a repeated pass converges on the same verdict');

    // At most one scheduled/in-flight retry per evidence key, ever.
    for (const key of Object.values(EVIDENCE_KEYS)) {
      assert.ok(countScheduledEvidenceRetries(db, row.id, key) <= 1,
        `row ${row.id} never schedules a duplicate retry for ${key}`);
    }

    // API projection, decision projection and stored terminal state agree.
    const fresh = db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id);
    const projection = completionDecisionProjection(db, fresh, projects.fixture);
    assert.equal(projection.state, shape.state, `projection agrees for row ${row.id}`);
    assert.equal(projection.verdict, first[index].decision.verdict);
    const storedState = JSON.parse(fresh.terminal_reason || '{}').state;
    assert.equal(storedState, shape.state, `stored terminal state agrees for row ${row.id}`);

    // History carries exactly one terminal transition for this row.
    const history = queue.getVerdictHistoryForRow(row.id);
    const terminalEvents = history.filter(entry => entry.event_type === 'terminal_verdict' || entry.event_type === 'evidence_timeout');
    assert.ok(terminalEvents.length <= 1, `row ${row.id} records one terminal transition`);
  });
});

// #8346: production q1524/q1526 had inferred exit grades before commit recovery.
test('#8346 recovered publication replaces only an inferred exit grade through the real writer', async () => {
  for (const kind of ['inferred', 'startup', 'partial', 'manual', 'unpublished', 'reported-failed', 'legacy-failed']) {
    const partial = kind === 'partial';
    const commit = kind === 'unpublished' ? localOnlyCommit : publishedCommit;
    const row = insertRow({ commit, status: partial ? 'partial' : 'failed', verdict: partial ? 'partial' : 'failed',
      terminalReason: { state: partial ? 'PARTIAL_IMPLEMENTATION' : 'FAILED',
        headline: kind === 'startup' ? 'Publication confirmed; the agent-reported verdict stands' : 'The run ended without a published commit',
        evidence: { source: kind === 'startup' ? 'agent-reported-startup-delayed' : kind === 'legacy-failed' ? 'verification' : 'process-exit-attribution',
          ...(kind === 'startup' ? { commit, publicationConfirmed: true } : {}) } } });
    db.prepare(`UPDATE prompts SET verdict_source=?, report_status=?, implementation_completeness=?, report_seen_at=? WHERE id=?`)
      .run(kind === 'manual' ? 'manual' : 'inferred', partial ? 'Partial' : 'Failed', partial ? 'incomplete' : null,
        (partial || kind === 'reported-failed') ? '2026-10-22T00:00:00.000Z' : null, row.id);
    const before = db.prepare('SELECT * FROM prompts WHERE id=?').get(row.id);
    if (['inferred', 'startup'].includes(kind)) assert.equal(shouldRecheckTerminalRow(before), true, kind + ' must reach the owner');
    const result = await settleCompletionDecisionWithGitEvidence({
      db, row: before, projectConfig: projects.fixture,
      correctionReason: 'remote_reverification',
      facts: [fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: commit }),
        fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: commit }),
        fact(EVIDENCE_KEYS.PUBLICATION, kind === 'unpublished' ? FACT_STATUS.ABSENT : FACT_STATUS.PRESENT, { sourceCommit: commit })],
      prepareGitEvidence: queue.prepareCanonicalVerdictGitEvidenceRequest,
      collectGitEvidence: request => runGitTaskInWorker(request.projectRoot, 'canonical-verdict-git-evidence', request.payload),
      applyVerdict: authoritativeWriter,
    });
    const fresh = db.prepare('SELECT * FROM prompts WHERE id=?').get(row.id);
    assert.equal(fresh.verdict, ['inferred', 'startup'].includes(kind) ? 'shipped' : partial ? 'partial' : 'failed', kind + ': ' + JSON.stringify(result.verdictResult));
    if (['inferred', 'startup'].includes(kind)) {
      assert.equal(JSON.parse(fresh.terminal_reason).state, 'SHIPPED');
      assert.equal(shouldRecheckTerminalRow(fresh), false, 'the successful refresh settles normally');
    }
    if (partial) assert.equal(fresh.implementation_completeness, 'incomplete');
  }
});


test('#8374 published complete source can correct its inferred failed grade after review receipt recovery', async () => {
  const reviewBranch = 'codex/review-recovery-8374';
  git(seed, ['commit', '--allow-empty', '-m', '[Fixture] Prompt #7187 — additive source acceptance']);
  const receiptCommit = git(seed, ['rev-parse', 'HEAD']);
  assert.notEqual(receiptCommit, publishedCommit);
  git(seed, ['push', 'origin', `HEAD:refs/heads/${reviewBranch}`]);
  git(checkout, ['fetch', 'origin', `refs/heads/${reviewBranch}:refs/remotes/origin/${reviewBranch}`]);
  git(checkout, ['branch', reviewBranch, receiptCommit]);
  for (const kind of ['complete', 'partial', 'reported-failed', 'manual', 'no-push-receipt']) {
    const partial = kind === 'partial';
    const row = insertRow({ commit: publishedCommit, status: partial ? 'partial' : 'failed',
      verdict: partial ? 'partial' : 'failed', terminalReason: { state: partial ? 'PARTIAL' : 'FAILED',
        headline: 'Failed: session ended unexpectedly', evidence: { logTail: null, exitCode: null, signal: null } } });
    db.prepare(`UPDATE prompts SET integrated_commit_hash=?, run_commit_hash=?, reported_commit_hash=?,
      integration_method='fast_forward', report_status=?, implementation_completeness=?, verification_status='blocked',
      report_seen_at='2026-10-24T06:07:44.391Z', verdict_source=?, verdict_source_canonical=?, push_confirmed_at=?, metadata=? WHERE id=?`)
      .run(receiptCommit, publishedCommit, publishedCommit,
        partial ? 'Partial' : kind === 'reported-failed' ? 'Failed' : 'Shipped', partial ? 'incomplete' : 'complete',
        kind === 'manual' ? 'manual' : 'inferred', kind === 'manual' ? 'manual' : 'inferred',
        kind === 'no-push-receipt' ? null : '2026-10-26T21:17:42.000Z',
        JSON.stringify({ publicationIntent: { requirement: 'remote-canonical', remote: 'origin', branch: reviewBranch, reviewOnly: true },
          canonicalRunIdentity: { canonicalRef: 'refs/heads/main' } }), row.id);
    let gitEvidence;
    const result = await settleCompletionDecisionWithGitEvidence({ db,
      row: db.prepare('SELECT * FROM prompts WHERE id=?').get(row.id), projectConfig: projects.fixture,
      correctionReason: 'remote_reverification',
      facts: [fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
        fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
        fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit })],
      prepareGitEvidence: queue.prepareCanonicalVerdictGitEvidenceRequest,
      collectGitEvidence: async request => { gitEvidence = await runGitTaskInWorker(request.projectRoot, 'canonical-verdict-git-evidence', request.payload); return gitEvidence; },
      applyVerdict: authoritativeWriter,
    });
    const after = db.prepare('SELECT * FROM prompts WHERE id=?').get(row.id);
    assert.equal(gitEvidence?.postPublishAssertions?.branch?.canonicalRef, `refs/heads/${reviewBranch}`);
    assert.equal(after.verdict, kind === 'complete' ? 'shipped' : partial ? 'partial' : 'failed', kind + ': ' + JSON.stringify({ reason: result.verdictResult?.reason, assertions: gitEvidence?.postPublishAssertions, decision: result.decision }));
    assert.equal(after.verification_status, 'blocked');
    assert.equal(after.report_status, partial ? 'Partial' : kind === 'reported-failed' ? 'Failed' : 'Shipped');
  }
});
