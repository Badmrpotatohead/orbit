// #7623a — an agent-reported Partial whose commit is on origin must settle as
// Partial, never Shipped or Failed. Two live rows broke this in opposite
// directions on 2026-09-17/18:
//
//   DOWNWARD — Cadenze #329 (q12285): the agent's report said Partial and
//   named a commit that is an ancestor of origin/master, but the row settled
//   verdict=failed, verdict_source=inferred.
//
//   UPWARD — HereForIt #1468 (q12281): report_status=Partial, but the row
//   settled verdict=shipped.
//
// Root cause: `_collectCanonicalSettlementCandidate` (src/server.js) is the
// FIRST writer to grade an ended run — it runs before queue.js's
// `_planCompletionFinalization` ever sees the row. Two of its branches
// produced a verdict without ever marking `evidence.agentReportedSettlementVerdict`,
// the one field `_planCompletionFinalization`'s `honoursAgentReportedVerdict`
// (#7220) checks before letting Git facts (published/integrated/verification)
// override the agent's own grade:
//
//   1. The "verified commit reachable from local HEAD" branch returned
//      verdict:'shipped' UNCONDITIONALLY — it never consulted report_status at
//      all. This is the UPWARD case: a landed commit promoted a reported
//      Partial straight to Shipped, in the one place the project rule ("a
//      landed commit NEVER promotes a reported partial or failed to shipped")
//      is supposed to be enforced.
//   2. The `resolveCompletionEvidenceForRow`-derived branch DID read the
//      agent's own status ('partial'/'failed') into `verdict`, but never told
//      the downstream fact-override gate that this grade WAS the agent's
//      word — so a same-cycle fact (verification not yet confirmed, because
//      the commit was only 'integrated-awaiting-push') could clobber it to
//      'failed' one call later, in queue.js. This is the DOWNWARD case.
//
// Fix: both branches now call `agentReportedSettlementVerdict(row)` (the same
// push-reconciliation.js reader #7220 already trusts for this exact question)
// and, when it returns 'partial'/'failed', use that as the verdict and mark
// `evidence.agentReportedSettlementVerdict` so `_planCompletionFinalization`
// preserves it downstream. No new verdict source, healer, or sweep — this
// reuses the #7220 mechanism at the one call site that was missing it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildCanonicalLocalShipEvidence } from '../src/evidence-incomplete-auto-triage.js';
import { recordCompletionEvidence, resolveCompletionEvidenceForRow } from '../src/completion-evidence.js';
import { resolveAuthoritativeNoChange } from '../src/authoritative-no-change.js';
import { agentReportedSettlementVerdict } from '../src/push-reconciliation.js';
import { agentReportFromRow } from '../src/completion-report-ingestion.js';
import { COMPLETION_VERDICT_SOURCES, verdictFromAgentReport } from '../src/completion-verdict-authority.js';
import { isCommitlessExpectedOutcome } from '../src/pty-two-signal.js';
import { TERMINAL_STATES } from '../src/terminal-reason.js';
import { DatabaseSync } from './helpers/sqlite.mjs';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = serverSource.indexOf(startMarker);
  const end = serverSource.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} must remain extractable`);
  return serverSource.slice(start, end);
}

// Extracts the real, unmodified `_collectCanonicalSettlementCandidate` body
// from src/server.js and wires it to fakes/real-pure-functions for the
// dependencies it closes over, so this test exercises the actual production
// code rather than a re-implementation of it.
function createCandidateHarness({
  config,
  db,
  commitReachableFromHead = async () => false,
  resultFile = null,
} = {}) {
  const candidateSource = sourceBetween(
    '  async function _collectCanonicalSettlementCandidate(',
    '\n\n  /**\n   * A row whose commit is integrated into canonical but NOT confirmed',
  );
  const factory = new Function('deps', `
    const {
      config, TERMINAL_STATES, COMPLETION_VERDICT_SOURCES,
      buildCanonicalLocalShipEvidence, resolveCompletionEvidenceForRow,
      resolveAuthoritativeNoChange, agentReportedSettlementVerdict,
      agentReportFromRow, verdictFromAgentReport, isCommitlessExpectedOutcome,
      fs, getDb,
      _verifiedCommitHashForFinalizingRow, _commitReachableFromHeadAsync,
      _resultFilePathForRow,
    } = deps;
    ${candidateSource}
    return _collectCanonicalSettlementCandidate;
  `);
  return factory({
    config,
    TERMINAL_STATES,
    COMPLETION_VERDICT_SOURCES,
    buildCanonicalLocalShipEvidence,
    resolveCompletionEvidenceForRow,
    resolveAuthoritativeNoChange,
    agentReportedSettlementVerdict,
    agentReportFromRow,
    verdictFromAgentReport,
    isCommitlessExpectedOutcome,
    fs: { readFile: async () => { if (resultFile) return resultFile; throw new Error('ENOENT'); } },
    getDb: () => db,
    _verifiedCommitHashForFinalizingRow(row) {
      const commit = String(row?.commit_verified_hash || row?.reported_commit_hash || row?.integrated_commit_hash || '').trim().toLowerCase();
      return /^[a-f0-9]{7,64}$/i.test(commit) ? commit : null;
    },
    _commitReachableFromHeadAsync: commitReachableFromHead,
    _resultFilePathForRow: () => '/fixture/result.json',
  });
}

const COMMIT = 'f8abe50bc92c1111111111111111111111111111';

// ─── UPWARD — HereForIt #1468 / q12281 shape: a Partial report whose commit
// is verified reachable from local HEAD. ────────────────────────────────────
test('#7623a a reachable commit does not promote an agent-reported Partial to Shipped', async () => {
  const db = new DatabaseSync(':memory:');
  const collect = createCandidateHarness({
    config: { projects: { hereforit: { path: '/fixture/hereforit' } } },
    db,
    commitReachableFromHead: async () => true,
  });
  const row = {
    id: 12281,
    project: 'hereforit',
    report_status: 'Partial',
    commit_verified_hash: COMMIT,
  };
  const candidate = await collect(row, { expireIfUnresolved: true });
  assert.equal(candidate.verdict, 'partial', 'the agent word decides, not the reachable commit');
  assert.equal(candidate.source, 'agent_report');
  assert.equal(candidate.evidence.agentReportedSettlementVerdict, 'partial');
  assert.equal(candidate.evidence.commit, COMMIT, 'the commit is still recorded as delivery evidence');
  assert.equal(candidate.terminalReason.state, TERMINAL_STATES.WORK_NOT_COMMITTED);
});

test('#7623a a reachable commit still ships when the agent reported Shipped (or nothing)', async () => {
  const db = new DatabaseSync(':memory:');
  const collect = createCandidateHarness({
    config: { projects: { fixture: { path: '/fixture/proj' } } },
    db,
    commitReachableFromHead: async () => true,
  });
  const shippedReport = await collect({ id: 1, project: 'fixture', report_status: 'Shipped', commit_verified_hash: COMMIT });
  assert.equal(shippedReport.verdict, 'shipped');
  assert.equal(shippedReport.evidence.agentReportedSettlementVerdict, undefined);

  const noReport = await collect({ id: 2, project: 'fixture', report_status: null, commit_verified_hash: COMMIT });
  assert.equal(noReport.verdict, 'shipped', 'Git still gates Shipped when there is no agent word to preserve');
});

test('#7623a an agent-reported Shipped without a reachable commit does not settle Shipped', async () => {
  const db = new DatabaseSync(':memory:');
  const collect = createCandidateHarness({
    config: { projects: { fixture: { path: '/fixture/proj' } } },
    db,
    commitReachableFromHead: async () => false, // Git cannot yet confirm the commit
  });
  // No completion-evidence record and no result file: with nothing to prove
  // delivery, the row must not claim Shipped — the only honest answer is
  // evidence_incomplete, exactly as before this change (this branch's logic
  // is untouched; only the reachable-from-HEAD branch above was gated).
  const candidate = await collect({ id: 4, project: 'fixture', report_status: 'Shipped', commit_verified_hash: null }, { expireIfUnresolved: true });
  assert.notEqual(candidate.verdict, 'shipped', 'Git gates Shipped: no reachable commit means no Shipped claim');
  assert.equal(candidate.verdict, 'evidence_incomplete');
});

test('#7623a a reachable commit does not launder an agent-reported Failed into Shipped', async () => {
  const db = new DatabaseSync(':memory:');
  const collect = createCandidateHarness({
    config: { projects: { fixture: { path: '/fixture/proj' } } },
    db,
    commitReachableFromHead: async () => true,
  });
  const candidate = await collect({ id: 3, project: 'fixture', report_status: 'Failed', commit_verified_hash: COMMIT });
  assert.equal(candidate.verdict, 'failed');
  assert.equal(candidate.evidence.agentReportedSettlementVerdict, 'failed');
  assert.equal(candidate.terminalReason.state, TERMINAL_STATES.FAILED);
});

// ─── DOWNWARD — Cadenze #329 / q12285 shape: canonical completion evidence
// already carries the agent's own Partial grade, and the commit is not yet
// confirmed reachable from local HEAD (integration_push_state was still
// 'integrated-awaiting-push' — exactly why a same-cycle verification fact
// could clobber the grade downstream without this marker). ─────────────────
test('#7623a canonical completion evidence marks an agent-graded Partial so later facts cannot override it', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY)');
  db.prepare('INSERT INTO prompts (id) VALUES (?)').run(12285);
  recordCompletionEvidence(db, {
    queueRowId: 12285,
    project: 'cadenze',
    status: 'partial',
    commitHash: COMMIT,
    source: 'agent_report',
    finalState: 'WORK_NOT_COMMITTED',
    summary: 'Both commits are ancestors of cadenze origin/master.',
  });
  const collect = createCandidateHarness({
    config: { projects: { cadenze: { path: '/fixture/cadenze' } } },
    db,
    commitReachableFromHead: async () => false, // not yet reachable from local HEAD
  });
  const row = {
    id: 12285,
    project: 'cadenze',
    report_status: 'Partial',
    integrated_commit_hash: COMMIT,
    integration_push_state: 'integrated-awaiting-push',
  };
  const candidate = await collect(row, { expireIfUnresolved: true });
  assert.equal(candidate.verdict, 'partial');
  assert.equal(candidate.source, 'agent_report');
  assert.equal(candidate.evidence.agentReportedSettlementVerdict, 'partial',
    'downstream fact-based settlement (queue.js _planCompletionFinalization) must see this to preserve Partial');
});

test('#7623a canonical completion evidence marking a Failed grade is unaffected (result_file_recovery is not marked)', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY)');
  db.prepare('INSERT INTO prompts (id) VALUES (?)').run(999);
  recordCompletionEvidence(db, {
    queueRowId: 999,
    project: 'fixture',
    status: 'partial',
    commitHash: COMMIT,
    source: 'result-file-recovery',
    finalState: 'WORK_NOT_COMMITTED',
  });
  const collect = createCandidateHarness({
    config: { projects: { fixture: { path: '/fixture/proj' } } },
    db,
    commitReachableFromHead: async () => false,
  });
  const candidate = await collect({ id: 999, project: 'fixture', integrated_commit_hash: COMMIT }, { expireIfUnresolved: true });
  assert.equal(candidate.verdict, 'partial');
  assert.equal(candidate.source, 'result_file_recovery');
  assert.equal(candidate.evidence.agentReportedSettlementVerdict, undefined,
    'result-file recovery is inferred evidence, not the agent\'s own word, and must not claim the marker');
});
