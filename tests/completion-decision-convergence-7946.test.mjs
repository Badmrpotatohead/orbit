// Prompt #7946 cases of the #7187 completion-decision convergence suite: the
// real unified collector and writer, persisted evidence retries, and stale
// git-evidence suppression. Split out of completion-decision-convergence-7187
// unchanged (#7961) because together they overran the 240s per-file budget.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import {
  git, origin, seed, checkout, baselineCommit, publishedCommit, projects, queue, db, resolvePublicationDestination, EVIDENCE_KEYS, FACT_STATUS, submitCompletionFact, beginEvidenceObservation, readEvidenceRetry, scheduleEvidenceRetry, settleCompletionDecision, settleCompletionDecisionWithGitEvidence, runCompletionEvidenceRetries, resolveCommitAttributionLaunchBoundary, inspectAttributedReachableCommit, runGitTaskInWorker, insertRow, authoritativeWriter, fact,
} from './helpers/completion-decision-convergence-fixture.mjs';

const { filterImplementationCommits, isDeclaredReadOnlyAudit } = await import('../src/queue-finalization.js');
const { deriveCompletionDecision } = await import('../src/completion-decision.js');

test('#8182 unified collector rejects published diagnostic commits as implementation', async () => {
  const source = readFileSync('src/server.js', 'utf8');
  const start = source.indexOf('  async function _runUnifiedCompletionDecision(');
  const end = source.indexOf('  app._runUnifiedCompletionDecision', start);
  const context = vm.createContext({
    getDb: () => db, resolvePublicationDestination,
    queueBeginEvidenceObservation: beginEvidenceObservation,
    COMPLETION_EVIDENCE_KEYS: EVIDENCE_KEYS, COMPLETION_FACT_STATUS: FACT_STATUS,
    filterImplementationCommits, isDeclaredReadOnlyAudit,
    queuePrepareCanonicalVerdictGitEvidenceRequest: () => {},
    settleCompletionDecisionWithGitEvidence: ({ row, facts, projectConfig }) => ({ facts,
      decision: deriveCompletionDecision({ row, destination: resolvePublicationDestination(projectConfig),
        facts: Object.fromEntries(facts.map(fact => [fact.evidenceKey, fact])) }) }),
  });
  vm.runInContext(source.slice(start, end), context);
  let fixtureNumber = 81820;
  for (const scenario of [
    { files: ['context/audits/prompt-28-missing-reference-inputs.md'], shipped: false },
    { files: ['COMPLETION_LOG.md'], shipped: false },
    { files: ['src/feature.js', 'context/audits/report.md'], shipped: true },
    { files: ['context/audits/report.md'], audit: true, shipped: true },
  ]) {
    const row = insertRow({ promptNumber: String(fixtureNumber++), commit: publishedCommit });
    Object.assign(row, { expected_outcome: 'commit', prompt_type: scenario.audit ? 'audit' : 'standard',
      report_status: scenario.shipped ? 'Shipped' : 'Failed',
      implementation_completeness: scenario.shipped ? 'complete' : 'none' });
    const destination = resolvePublicationDestination(projects.fixture);
    const result = await context._runUnifiedCompletionDecision(row, projects.fixture, {
      precomputedScan: { ok: true, canonicalRefs: [destination.localRef, destination.remoteRef],
        candidates: [{ hash: publishedCommit, changedFiles: scenario.files, published: true, remotePublished: true }] },
    });
    assert.equal(result.facts[0].status, scenario.shipped ? FACT_STATUS.PRESENT : FACT_STATUS.ABSENT);
    assert.equal(result.decision.verdict, scenario.shipped ? 'shipped' : 'failed');
    assert.equal(result.decision.deliveryStatus, scenario.shipped ? 'shipped' : 'not_shipped');
    assert.equal(result.decision.deliveryLabel, scenario.shipped ? 'Shipped' : 'Not shipped');
  }
});

test('#7946 sanctioned settlement accepts two owned published commits through the real unified collector and writer', async () => {
  const commits = [];
  for (const file of ['task-7946.txt', 'policy-7946.txt']) {
    writeFileSync(join(seed, file), file);
    git(seed, ['add', '--', file]); git(seed, ['commit', '-m', `[Orbit] Prompt #7946 — ${file}`]);
    commits.push(git(seed, ['rev-parse', 'HEAD']));
  }
  git(seed, ['push', 'origin', 'main']); git(checkout, ['fetch', 'origin']);
  const row = insertRow({ promptNumber: '7946', commit: commits[1] });
  db.prepare("UPDATE prompts SET report_status='Partial', report_summary='Live acceptance pending', implementation_completeness='complete', verification_status='pending' WHERE id=?").run(row.id);
  for (const hash of commits) assert.equal(queue.claimPromptCommitOwnership(row.id, hash, { evidence: {
    queueRowId: row.id, project: 'fixture', branch: `run/q${row.id}`, runToken: 'fixture-run',
    launchAttemptId: 'attempt-1', baselineCommit, commitHash: hash,
  } }).ok, true);
  const source = readFileSync('src/server.js', 'utf8');
  let route;
  const events = [];
  const context = vm.createContext({
    app: { post: (_path, ...args) => { route = args.at(-1); } }, express: { json: () => () => {} },
    requireLocalhostOrToken: () => {}, resolve, log: () => {},
    getDb: () => db, queueGetById: id => db.prepare('SELECT * FROM prompts WHERE id=?').get(id),
    getLiveProjects: () => projects, _settleVerifiedDeadOwnerRows: async () => ({ settled: [] }),
    _verifyProcessIdentity: () => {}, _completeRecoveredEndedRun: () => {},
    resolvePublicationDestination, queueBeginEvidenceObservation: beginEvidenceObservation,
    COMPLETION_EVIDENCE_KEYS: EVIDENCE_KEYS, COMPLETION_FACT_STATUS: FACT_STATUS,
    filterImplementationCommits, isDeclaredReadOnlyAudit,
    runGitTaskInWorker, resolveCommitAttributionLaunchBoundary, settleCompletionDecisionWithGitEvidence,
    queuePrepareCanonicalVerdictGitEvidenceRequest: queue.prepareCanonicalVerdictGitEvidenceRequest,
    queueSetVerdict: authoritativeWriter, inspectAttributedReachableCommit,
    readDeliveredRunReportForRow: () => ({ ok: false, reason: 'report-delivery-not-configured' }),
    _invalidateActiveCompletionCache: () => {}, _scheduleProjectionRebuild: () => {},
    broadcastDeployEvent: event => events.push(event),
  });
  const collectorStart = source.indexOf('  async function _runUnifiedCompletionDecision(');
  const collectorEnd = source.indexOf('  app._runUnifiedCompletionDecision', collectorStart);
  vm.runInContext(source.slice(collectorStart, collectorEnd), context);
  const routeStart = source.indexOf("  app.post('/api/queue/:id/reverify-settle'");
  const routeEnd = source.indexOf('  // #7610', routeStart);
  vm.runInContext(source.slice(routeStart, routeEnd), context);
  let response, status = 200;
  await route({ params: { id: row.id } }, { status(value) { status = value; return this; }, json(value) { response = value; } });
  assert.equal(status, 200, JSON.stringify(response)); assert.equal(response.ok, true);
  assert.equal(response.executor, 'completion-decision-authority');
  assert.deepEqual(new Set(response.commits), new Set(commits)); assert.equal(response.verdict, 'partial');
  const settled = db.prepare('SELECT * FROM prompts WHERE id=?').get(row.id);
  assert.equal(settled.commit_verified_hash, commits[1]); assert.equal(settled.status, 'partial');
  assert.equal(settled.report_status, 'Partial'); assert.equal(settled.report_summary, 'Live acceptance pending');
  assert.equal(settled.verification_status, 'pending');
  assert.equal(JSON.parse(settled.terminal_reason).evidence.postPublishAssertions.passed, true);
  assert.equal(events.at(-1).type, 'queue-updated');
});

test('#7946 late publication and unavailable asynchronous assertions recover through persisted retry and the real writer', async () => {
  const row = insertRow({ commit: publishedCommit });
  db.prepare("UPDATE prompts SET report_status='Partial', report_summary='Live drain observation outstanding', implementation_completeness='complete', verification_status='pending' WHERE id=?").run(row.id);
  const read = () => db.prepare('SELECT * FROM prompts WHERE id=?').get(row.id);
  const observed = status => [
    fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
    fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
    fact(EVIDENCE_KEYS.PUBLICATION, status, { sourceCommit: publishedCommit }),
  ];
  let lastCollected = null;
  const run = async ({ facts = [], retryToken = null, unavailable = false, now = null } = {}) => settleCompletionDecisionWithGitEvidence({
    db, row: read(), projectConfig: projects.fixture, facts, retryToken, now, correctionReason: 'remote_reverification',
    prepareGitEvidence: queue.prepareCanonicalVerdictGitEvidenceRequest,
    collectGitEvidence: async request => {
      if (unavailable) throw new Error('worker temporarily unavailable');
      lastCollected = await runGitTaskInWorker(request.projectRoot, 'canonical-verdict-git-evidence', request.payload, { timeout: 120_000 });
      return lastCollected;
    },
    applyVerdict: authoritativeWriter,
  });
  const unavailable = await run({ facts: observed(FACT_STATUS.UNAVAILABLE), unavailable: true });
  assert.equal(unavailable.decision.retryable, true);
  assert.ok(readEvidenceRetry(db, row.id, EVIDENCE_KEYS.INTEGRATION));
  const late = await run({ facts: observed(FACT_STATUS.PRESENT), unavailable: true });
  assert.equal(late.decision.observations.publication, FACT_STATUS.PRESENT);
  const retry = readEvidenceRetry(db, row.id, EVIDENCE_KEYS.INTEGRATION);
  assert.equal(retry.state, 'scheduled');
  const outcomes = await runCompletionEvidenceRetries({
    db, readRow: id => db.prepare('SELECT * FROM prompts WHERE id=?').get(id),
    now: retry.nextEligibleAt,
    recheck: async (current, options) => {
      // Other existing convergence fixtures retain retry rows too; do not
      // recover their fake observations as if they belonged to this fixture.
      if (current.id !== row.id) return settleCompletionDecision({ db, row: current, projectConfig: projects.fixture, scheduleRetries: false });
      return run({ ...options, facts: observed(FACT_STATUS.PRESENT), now: retry.nextEligibleAt });
    },
  });
  assert.ok(outcomes.some(result => result.verdictResult?.row?.id === row.id));
  const settled = read();
  assert.equal(settled.status, 'partial'); assert.equal(settled.verdict, 'partial');
  assert.equal(settled.report_status, 'Partial');
  assert.equal(settled.report_summary, 'Live drain observation outstanding');
  assert.equal(settled.verification_status, 'pending');
  assert.equal(readEvidenceRetry(db, row.id, EVIDENCE_KEYS.INTEGRATION).state, 'resolved');
  assert.equal(lastCollected?.postPublishAssertions?.passed, true, JSON.stringify(lastCollected));
  assert.equal(JSON.parse(settled.terminal_reason).evidence.postPublishAssertions.passed, true,
    JSON.stringify(outcomes.map(result => ({ reason: result.verdictResult?.reason, rejected: result.verdictResult?.rejected, state: result.decision?.state }))));
});

test('#7946 assertions observed before newer facts or a row revision cannot publish stale completion truth', async () => {
  for (const advance of ['facts', 'row']) {
    const row = insertRow({ commit: publishedCommit });
    const result = await settleCompletionDecisionWithGitEvidence({
      db, row, projectConfig: projects.fixture, correctionReason: 'remote_reverification',
      facts: [fact(EVIDENCE_KEYS.IMPLEMENTATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
        fact(EVIDENCE_KEYS.INTEGRATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit }),
        fact(EVIDENCE_KEYS.PUBLICATION, FACT_STATUS.PRESENT, { sourceCommit: publishedCommit })],
      prepareGitEvidence: queue.prepareCanonicalVerdictGitEvidenceRequest,
      collectGitEvidence: async () => {
        if (advance === 'facts') submitCompletionFact(db, { queueRowId: row.id,
          evidenceKey: EVIDENCE_KEYS.PUBLICATION, status: FACT_STATUS.UNAVAILABLE, collector: 'newer-observation' });
        else db.prepare('UPDATE prompts SET verdict_write_seq=verdict_write_seq+1 WHERE id=?').run(row.id);
        return { ok: true, postPublishAssertions: { passed: true } };
      },
      applyVerdict: authoritativeWriter,
    });
    assert.equal(db.prepare('SELECT verdict FROM prompts WHERE id=?').get(row.id).verdict, 'evidence_incomplete');
    assert.equal(readEvidenceRetry(db, row.id, EVIDENCE_KEYS.INTEGRATION).state, 'scheduled');
    if (advance === 'facts') assert.equal(result.verdictResult.suppressed, 'completion-facts-advanced-during-git-observation');
    else assert.equal(result.verdictResult.reason, 'stale-precomputed-git-evidence');
  }
});

test('#7946 persisted retry cannot settle a newly queued attempt or an operator-cleared row', async () => {
  const rows = ['pending', 'cleared_error'].map(status => insertRow({ status }));
  let due;
  for (const row of rows) due = scheduleEvidenceRetry(db, { queueRowId: row.id, evidenceKey: EVIDENCE_KEYS.INTEGRATION }).retry.nextEligibleAt;
  const calls = [];
  await runCompletionEvidenceRetries({ db, now: due, readRow: id => db.prepare('SELECT * FROM prompts WHERE id=?').get(id),
    recheck: async row => { calls.push(row.id); return {}; } });
  for (const row of rows) {
    assert.equal(calls.includes(row.id), false);
    assert.equal(readEvidenceRetry(db, row.id, EVIDENCE_KEYS.INTEGRATION).state, 'resolved');
  }
});
